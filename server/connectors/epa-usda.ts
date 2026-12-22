import type pg from 'pg';
import type { ProductCategory } from '../config.ts';
import { mapWithConcurrency } from '../lib/concurrency.ts';
import {
  detectCategoriesFromText,
  detectGiantParent,
  detectIndustrialCleaningEntity,
  detectSelfManufacturer,
  detectWholesaleBuyerEntity,
  isGarbageOrGenericBrandName,
  normalizeCompanyName,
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
}

/** Supplement EPA Safer Choice with USDA BioPreferred consumer laundry & dishwashing certified brands. */
async function discoverUsdaBioPreferredRows(): Promise<EpaRow[]> {
  const out: EpaRow[] = [];
  try {
    const hits = await searchSearxng(
      'site:biopreferred.gov ("laundry detergent" OR "laundry pods" OR "dishwasher detergent" OR "dishwashing")',
      10,
    );
    for (const h of hits) {
      const text = `${h.title} ${h.content}`;
      const companyMatch =
        text.match(/(?:Company|Manufacturer|Brand)\s*:\s*([A-Z][A-Za-z0-9\s.,&'-]{2,50}?)(?:\s*[|·\-]|$)/i)?.[1]?.trim() ||
        h.title.split(/\s*[-|–—]\s*/)[0]?.replace(/^USDA BioPreferred\s*/i, '').trim();
      if (!companyMatch || companyMatch.length < 3 || /^biopreferred|catalog|product/i.test(companyMatch)) continue;
      if (isGarbageOrGenericBrandName(companyMatch).isGarbage) continue;
      if (detectGiantParent(companyMatch).isGiant || detectSelfManufacturer(companyMatch).isSelfMfg || detectIndustrialCleaningEntity(companyMatch, text).isIndustrial) continue;
      out.push({
        Name: h.title.slice(0, 140),
        Partner: companyMatch,
        sector: 'Home',
        sectorType: /dish/i.test(text) ? 'Automatic Dishwasher Detergents' : 'Laundry Products (USDA BioPreferred)',
        PartnerSince: 'USDA BioPreferred',
        Id: `USDA-${companyMatch.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 16)}`,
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
): Promise<{ totalPartnersParsed: number; qualified: number; excludedGiants: number; brandIds: string[]; errors: string[] }> {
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

  let qualified = 0;
  let excludedGiants = 0;
  const brandIds: string[] = [];

  const existingPartners = new Set(
    (
      await pool.query<{ canonical_name: string }>(
        "SELECT canonical_name FROM brands WHERE workspace_id = $1 AND 'EPA_USDA_REGISTRY' = ANY(discovery_sources)",
        [workspaceId],
      )
    ).rows.map((r) => normalizeCompanyName(r.canonical_name)),
  );

  // Prioritize unsynced retail grocers & household pod/liquid brands
  const pendingPartners = [...byPartner.entries()]
    .filter(([name]) => !existingPartners.has(normalizeCompanyName(name)))
    .sort((a, b) => {
      const aBiz = detectWholesaleBuyerEntity(a[0]).isBuyer ? 1 : 0;
      const bBiz = detectWholesaleBuyerEntity(b[0]).isBuyer ? 1 : 0;
      return bBiz - aBiz;
    });
  const batch = (pendingPartners.length ? pendingPartners : [...byPartner.entries()]).slice(0, maxPartnersToEnrich);

  await mapWithConcurrency(batch, 4, async ([partnerName, items]) => {
    try {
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
      const categories = mapEpaCategories(items);
      const hasPodOrPac = categories.length > 0 || items.some((i) => /\b(pod|pods|pac|pacs|tablet|tablets|tab|tabs|sheet|sheets|beads?|crystals?)\b/i.test(i.Name));

      let probed = null;
      if (links.domain) {
        try {
          probed = await probeStorefrontDomain(pool, workspaceId, links.domain, {
            discoverySource: 'EPA_USDA_REGISTRY',
            hintBrandName: partnerName,
            icpSegmentHint: isDistributorBuyer ? 'B_DISTRIBUTOR' : undefined,
          });
        } catch {
          // domain probe optional
        }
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

      const brandId = probed?.brandId
        ? probed.brandId
        : (
            await upsertBrandEntity(pool, workspaceId, {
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
            })
          ).id;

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
        signalType: isDistributorBuyer ? 'EPA_COMMERCIAL_BUYER' : hasPodOrPac ? 'EPA_CERTIFIED' : 'ADJACENT_EXPANSION',
        trustTier: 'STRUCTURED_FACT',
        severityScore: isDistributorBuyer ? 22 : hasPodOrPac ? 18 : 20,
        sampleSize: items.length,
        headline: isDistributorBuyer
          ? `EPA Safer Choice 零售商超贴牌渠道 (${items.length} 款家用洗涤在册，${wholesaleCls.label || '连锁商超'})`
          : hasPodOrPac
            ? `EPA Safer Choice 官方名录认证品牌 (${items.length} 款家用衣物/洗碗产品在册，含固体/片剂/凝珠)`
            : `EPA Safer Choice 家用洗护合规品牌 (${items.length} 款家用洗涤液在册，具备凝珠扩品潜力)`,
        summary: `EPA Safer Choice 精确检索（Partner="${partnerName}"）：${items.slice(0, 3).map((x) => `${x.Name} [${x.sector}/${x.sectorType}]`).join('；')}。`,
        verbatimQuotes,
        sourceConnectorType: 'EPA_USDA_REGISTRY',
        sourceUrl: epaDeepUrl,
        dedupKey: `epa:${partnerName}`,
      });

      qualified++;
      brandIds.push(brandId);
    } catch (e) {
      errors.push(`${partnerName}: ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  return {
    totalPartnersParsed: byPartner.size,
    qualified,
    excludedGiants,
    brandIds,
    errors,
  };
}
