import type pg from 'pg';
import { scanCandidates } from '../lib/discovery.ts';
import type { ProductCategory } from '../config.ts';
import {
  detectCategoriesFromText,
  detectGiantParent,
  detectIndustrialCleaningEntity,
  detectSelfManufacturer,
  detectWholesaleBuyerEntity,
  isGarbageOrGenericBrandName,
  upsertBrandEntity,
  upsertSignal,
  upsertSku,
} from '../lib/entity-gate.ts';
import { resolveEntityWebsiteAndLinkedin } from '../lib/entity-resolver.ts';
import { safePublicFetch, searchSearxng } from '../lib/ssrf.ts';
import { probeStorefrontDomain } from './shopify-probe.ts';

interface EpaRow {
  Name: string;
  Partner: string;
  sector: string;
  sectorType: string;
  PartnerSince?: string;
  Id?: string;
  UPCs?: string;
  fragrance?: string | null;
  usdaUrl?: string;
}

/** USDA search snippets identify leads, not certified products. */
async function discoverUsdaBioPreferredRows(): Promise<EpaRow[]> {
  const out: EpaRow[] = [];
  try {
    const hits = await searchSearxng(
      'site:biopreferred.gov ("laundry detergent" OR "laundry pods" OR "dishwasher detergent" OR "dishwashing")',
      10,
    );
    for (const h of hits) {
      const text = `${h.title} ${h.content}`;
      if (!/^https:\/\/(?:[a-z0-9-]+\.)*biopreferred\.gov\//i.test(h.url) || !/\b(laundry|dishwasher|dishwashing)\b/i.test(text)) continue;
      const companyMatch = text.match(/(?:Company|Manufacturer|Brand)\s*:\s*([A-Z][A-Za-z0-9\s.,&'-]{2,50}?)(?:\s*[|·]|$)/i)?.[1]?.trim();
      if (!companyMatch || companyMatch.length < 3 || /^biopreferred|catalog|product/i.test(companyMatch)) continue;
      if (isGarbageOrGenericBrandName(companyMatch).isGarbage) continue;
      if (detectGiantParent(companyMatch).isGiant || detectSelfManufacturer(companyMatch).isSelfMfg || detectIndustrialCleaningEntity(companyMatch, text).isIndustrial) continue;
      out.push({
        Name: h.title.slice(0, 140),
        Partner: companyMatch,
        sector: '',
        sectorType: '',
        usdaUrl: h.url,
      });
    }
  } catch {
    // USDA BioPreferred optional enrichment
  }
  return out;
}

export function mapEpaCategories(rows: Array<Pick<EpaRow, 'Name' | 'sectorType'>>): ProductCategory[] {
  const cats = new Set<ProductCategory>();
  for (const r of rows) {
    const detected = detectCategoriesFromText(`${r.Name || ''} ${r.sectorType || ''}`);
    for (const c of detected) cats.add(c);
  }
  return [...cats];
}

export async function runEpaRegistrySync(
  pool: pg.Pool,
  workspaceId: string,
  maxPartnersToEnrich = 25,
) {
  const errors: string[] = [];
  const [res, usdaRows] = await Promise.all([
    safePublicFetch('https://www.epa.gov/saferchoice/products', {
      timeoutMs: 12_000,
      maxBytes: 4 * 1024 * 1024,
      accept: 'text/html',
    }),
    discoverUsdaBioPreferredRows(),
  ]);
  if (res.status !== 200) {
    throw new Error(`EPA Safer Choice HTTP ${res.status}`);
  }

  const match = res.body.match(/var\s+dataSet\s*=\s*(\[[\s\S]*?\]);/);
  if (!match) {
    throw new Error('Could not locate embedded dataSet JSON on EPA Safer Choice page');
  }

  const allRows = JSON.parse(match[1]) as EpaRow[];
  const laundryDishRows = allRows.filter((r) => {
    // Exclude EPA Business industrial warewash / institutional drum chemicals cleanly
    if (r.sector !== 'Home') return false;
    const sec = String(r.sectorType || '');
    const name = String(r.Name || '');
    return (
      /^Laundry Products\b/i.test(sec) ||
      /^Automatic Dishwasher Detergents$/i.test(sec) ||
      /^Dish Soaps$/i.test(sec) ||
      /\b(laundry|dishwasher\s*(?:pod|pac|tab|gel|detergent))\b/i.test(name)
    );
  });

  const byPartner = new Map<string, EpaRow[]>();
  for (const row of [...laundryDishRows, ...usdaRows]) {
    const partner = String(row.Partner || '').trim();
    if (!partner) continue;
    if (!byPartner.has(partner)) byPartner.set(partner, []);
    byPartner.get(partner)!.push(row);
  }

  const partners = [...byPartner.entries()]
    .sort((a, b) => {
      const aBiz = detectWholesaleBuyerEntity(a[0]).isBuyer ? 1 : 0;
      const bBiz = detectWholesaleBuyerEntity(b[0]).isBuyer ? 1 : 0;
      return bBiz - aBiz;
    });
  let excludedGiants = 0;
  const batch = await scanCandidates(pool, workspaceId, 'EPA_USDA_REGISTRY', partners, maxPartnersToEnrich, errors,
    ([name, items]) => ({ key: name, name, evidence: items.map(i => JSON.stringify([i.Id, i.Name, i.sectorType, i.UPCs, i.PartnerSince, i.usdaUrl])).sort() }),
    async ([partnerName, records]) => {
      const items = records.filter(r => !r.usdaUrl);
      const usda = records.filter(r => r.usdaUrl);
      const giant = detectGiantParent(partnerName);
      const selfMfg = detectSelfManufacturer(partnerName);
      const industrial = detectIndustrialCleaningEntity(partnerName, items.map((x) => `${x.Name} ${x.sectorType}`).join(' '));
      if (giant.isGiant || selfMfg.isSelfMfg || industrial.isIndustrial) {
        await upsertBrandEntity(pool, workspaceId, {
          canonicalName: partnerName,
          parentCompany: giant.parent,
          icpSegment: giant.isGiant ? 'EXCLUDED_GIANT' : selfMfg.isSelfMfg ? 'SELF_MANUFACTURER' : 'REJECTED',
          discoverySource: 'EPA_USDA_REGISTRY',
          metadata: selfMfg.isSelfMfg
            ? { exclusion_reason: selfMfg.reason }
            : industrial.isIndustrial
              ? { exclusion_reason: industrial.reason }
              : {},
        });
        excludedGiants++;
        return;
      }

      const wholesaleCls = detectWholesaleBuyerEntity(
        partnerName,
        items.map((x) => `${x.sector} ${x.sectorType} ${x.Name}`).join(' '),
      );
      const isDistributorBuyer = wholesaleCls.isBuyer;
      const links = await resolveEntityWebsiteAndLinkedin(
        partnerName,
        isDistributorBuyer ? 'supermarket private label household laundry' : 'laundry detergent cleaning',
      );
      if (!items.length && !links.websiteVerified) return;
      const categories = mapEpaCategories(items);
      const hasPodOrPac = categories.length > 0;

      let probed = null;
      if (links.domain) {
        probed = await probeStorefrontDomain(pool, workspaceId, links.domain, {
          discoverySource: 'EPA_USDA_REGISTRY',
          hintBrandName: partnerName,
          icpSegmentHint: isDistributorBuyer ? 'B_DISTRIBUTOR' : undefined,
        });
      }
      if (probed?.excludedGiant) {
        excludedGiants++;
        return;
      }

      const targetSegment: 'B_DISTRIBUTOR' | 'A1_NATIVE' | 'A2_ADJACENT' = isDistributorBuyer
        ? 'B_DISTRIBUTOR'
        : hasPodOrPac
          ? 'A1_NATIVE'
          : 'A2_ADJACENT';

      if (!items.length && !probed) return;
      const brand = probed
        ? { id: probed.brandId, created: probed.created, icpSegment: probed.icpSegment }
        : await upsertBrandEntity(pool, workspaceId, {
          canonicalName: partnerName,
          domain: links.domain,
          website: links.website,
          linkedinUrl: links.linkedinUrl,
          icpSegment: targetSegment,
          categories,
          discoverySource: 'EPA_USDA_REGISTRY',
          metadata: {
            epa_certified_count: items.length,
            epa_partner_since: items[0]?.PartnerSince || '',
            epa_sector: 'Home',
            buyer_kind: wholesaleCls.buyerKind || '',
          },
        });
      if (['EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'REJECTED'].includes(brand.icpSegment)) return;
      const brandId = brand.id;

      if (usda.length) {
        await upsertSignal(pool, workspaceId, brandId, {
          signalType: 'USDA_BIOPREFERRED_HINT', trustTier: 'INFERRED_HYPOTHESIS', severityScore: 6,
          headline: 'USDA BioPreferred 检索线索，产品认证待核实', summary: usda[0].Name,
          sourceConnectorType: 'EPA_USDA_REGISTRY', sourceUrl: usda[0].usdaUrl,
          verbatimQuotes: usda.map(r => ({ quote: r.Name, url: r.usdaUrl })),
          sampleSize: usda.length, snapshot: true, dedupKey: `usda:${partnerName}`,
        });
      }
      if (!items.length) return brand;

      if (targetSegment === 'B_DISTRIBUTOR' && probed?.brandId) {
        await pool.query(
          `UPDATE brands SET
             icp_segment = CASE WHEN icp_segment IN ('EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'REJECTED') THEN icp_segment ELSE 'B_DISTRIBUTOR' END,
             metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
             updated_at = NOW()
           WHERE id = $1`,
          [
            brandId,
            JSON.stringify({
              epa_certified_count: items.length,
              epa_sector: 'Home',
              buyer_kind: wholesaleCls.buyerKind || 'RETAIL_CHAIN',
            }),
          ],
        );
      }

      const epaDeepUrl = `https://www.epa.gov/saferchoice/products#search=${encodeURIComponent(partnerName)}`;
      for (const item of items.slice(0, 5)) {
        await upsertSku(pool, workspaceId, brandId, {
          channel: 'EPA_REGISTRY',
          externalSkuId: item.Id || item.Name,
          category: mapEpaCategories([item])[0] || 'ADJACENT_HOME_CARE',
          title: item.Name,
          productUrl: epaDeepUrl,
          rawAttributes: { sector: item.sector, sectorType: item.sectorType, partnerSince: item.PartnerSince, upcs: item.UPCs },
        });
      }

      const verbatimQuotes = items.slice(0, 3).map((x) => ({
        quote: `[EPA Id: ${x.Id || 'N/A'} | ${x.sector}] ${x.Name} | Partner: ${x.Partner} (Since ${x.PartnerSince || 'N/A'}) | Type: ${x.sectorType} | UPC: ${x.UPCs || 'N/A'}`,
        url: epaDeepUrl,
      }));

      await upsertSignal(pool, workspaceId, brandId, {
        snapshot: true,
        signalType: isDistributorBuyer ? 'EPA_COMMERCIAL_BUYER' : hasPodOrPac ? 'EPA_CERTIFIED' : 'ADJACENT_EXPANSION',
        trustTier: 'STRUCTURED_FACT',
        severityScore: isDistributorBuyer ? 22 : hasPodOrPac ? 18 : 20,
        sampleSize: items.length,
        headline: isDistributorBuyer
          ? `EPA Safer Choice 名录中的零售企业 (${items.length} 款家用洗涤在册，${wholesaleCls.label || '连锁商超'})`
          : hasPodOrPac
            ? `EPA Safer Choice 名录收录产品 (${items.length} 款家用衣物/洗碗产品在册，含固体/片剂/凝珠)`
            : `EPA Safer Choice 收录 ${items.length} 款家用洗护产品，凝珠品类待核实`,
        summary: `EPA Safer Choice 精确检索（Partner="${partnerName}"）：${items.slice(0, 3).map((x) => `${x.Name} [${x.sector}/${x.sectorType}]`).join('；')}。`,
        verbatimQuotes,
        sourceConnectorType: 'EPA_USDA_REGISTRY',
        sourceUrl: epaDeepUrl,
        dedupKey: `epa:${partnerName}`,
      });

      return brand;
    });

  return { ...batch, totalPartnersParsed: byPartner.size, qualified: batch.brandIds.length, excludedGiants, errors };
}
