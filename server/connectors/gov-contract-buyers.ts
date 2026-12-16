import type pg from 'pg';
import type { ProductCategory } from '../config.ts';
import {
  classifyShipperType,
  detectCategoriesFromText,
  detectGiantParent,
  detectSelfManufacturer,
  detectWholesaleBuyerEntity,
  normalizeCompanyName,
  upsertBrandEntity,
  upsertSignal,
} from '../lib/entity-gate.ts';
import { resolveEntityWebsiteAndLinkedin } from '../lib/entity-resolver.ts';
import { probeStorefrontDomain } from './shopify-probe.ts';

const USA_SPENDING_URL = 'https://api.usaspending.gov/api/v2/search/spending_by_award/';

export interface GovAwardRecord {
  awardId: string;
  internalId: string;
  recipientName: string;
  awardAmount: number;
  description: string;
}

export interface GovBuyerAggregate {
  normalizedName: string;
  recipientName: string;
  totalAwardUsd: number;
  poCount: number;
  topAwardInternalId: string;
  topAwardId: string;
  awardIds: string[];
  descriptions: string[];
  categories: ProductCategory[];
}

function inferGovPoCategories(descriptions: string[]): ProductCategory[] {
  const joined = descriptions.join(' ');
  const detected = detectCategoriesFromText(joined);
  if (detected.length > 0) return detected;
  const out = new Set<ProductCategory>();
  if (/dishwash|dish\s*washing|ware\s*wash|pot\s*&\s*pan/i.test(joined)) out.add('DISHWASHER_TABLETS');
  if (/laundry|detergent|fabric|bleach/i.test(joined)) out.add('LAUNDRY_PODS');
  return out.size > 0 ? [...out] : ['LAUNDRY_PODS'];
}

/** Aggregate raw USAspending PO records into ranked unique B2B supplier/distributor buyer entities. */
export function aggregateGovContractBuyers(records: GovAwardRecord[]): GovBuyerAggregate[] {
  const map = new Map<
    string,
    {
      recipientName: string;
      totalAwardUsd: number;
      maxSingleAward: number;
      topAwardInternalId: string;
      topAwardId: string;
      awardIds: Set<string>;
      descriptions: Set<string>;
    }
  >();

  for (const r of records) {
    const recipientName = String(r.recipientName || '').trim();
    const desc = String(r.description || '').trim();
    if (!recipientName || recipientName.length < 3 || /^miscellaneous\s+foreign/i.test(recipientName)) continue;
    if (classifyShipperType(recipientName) === 'LOGISTICS') continue;

    // Require genuine detergent/pod/dishwashing context so broad JanSan hardware awards don't leak in
    if (!/\b(laundry|detergent|dishwasher|dishwashing|pod|pods|pac|pacs|paks|easy\s*paks|cleaning\s*tablet)\b/i.test(desc)) {
      continue;
    }

    const norm = normalizeCompanyName(recipientName);
    if (!norm || norm.length < 3) continue;

    const amt = Number.isFinite(Number(r.awardAmount)) && Number(r.awardAmount) > 0 ? Number(r.awardAmount) : 0;
    const prev = map.get(norm);
    if (!prev) {
      map.set(norm, {
        recipientName,
        totalAwardUsd: amt,
        maxSingleAward: amt,
        topAwardInternalId: r.internalId,
        topAwardId: r.awardId,
        awardIds: new Set(r.awardId ? [r.awardId] : []),
        descriptions: new Set(desc ? [desc] : []),
      });
    } else {
      prev.totalAwardUsd += amt;
      if (amt >= prev.maxSingleAward && r.internalId) {
        prev.maxSingleAward = amt;
        prev.topAwardInternalId = r.internalId;
        prev.topAwardId = r.awardId;
      }
      if (r.awardId) prev.awardIds.add(r.awardId);
      if (desc) prev.descriptions.add(desc);
    }
  }

  return [...map.entries()]
    .map(([normalizedName, g]) => {
      const descriptions = [...g.descriptions];
      return {
        normalizedName,
        recipientName: g.recipientName,
        totalAwardUsd: Math.round(g.totalAwardUsd),
        poCount: g.awardIds.size || descriptions.length || 1,
        topAwardInternalId: g.topAwardInternalId,
        topAwardId: g.topAwardId,
        awardIds: [...g.awardIds],
        descriptions,
        categories: inferGovPoCategories(descriptions),
      };
    })
    .sort((a, b) => b.poCount * 20_000 + b.totalAwardUsd - (a.poCount * 20_000 + a.totalAwardUsd));
}

async function queryUsaSpendingAwards(filters: Record<string, unknown>, limit = 50): Promise<GovAwardRecord[]> {
  try {
    const res = await fetch(USA_SPENDING_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'BoteinResearch/2.0 (ops@lancco.com)',
      },
      body: JSON.stringify({
        fields: ['Award ID', 'Recipient Name', 'Award Amount', 'Description'],
        filters,
        page: 1,
        limit,
        sort: 'Award Amount',
        order: 'desc',
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as {
      results?: Array<{
        'Award ID'?: string;
        'Recipient Name'?: string;
        'Award Amount'?: number;
        Description?: string;
        generated_internal_id?: string;
      }>;
    };
    return (data.results || []).map((x) => ({
      awardId: String(x['Award ID'] || ''),
      internalId: String(x.generated_internal_id || ''),
      recipientName: String(x['Recipient Name'] || ''),
      awardAmount: Number(x['Award Amount'] || 0),
      description: String(x.Description || ''),
    }));
  } catch {
    return [];
  }
}

async function fetchAwardRecipientProfile(internalId: string): Promise<{
  hqAddress: string;
  uei: string;
  businessCategories: string[];
}> {
  if (!internalId) return { hqAddress: '', uei: '', businessCategories: [] };
  try {
    const res = await fetch(`https://api.usaspending.gov/api/v2/awards/${encodeURIComponent(internalId)}/`, {
      headers: { 'User-Agent': 'BoteinResearch/2.0 (ops@lancco.com)', Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { hqAddress: '', uei: '', businessCategories: [] };
    const json = (await res.json()) as {
      recipient?: {
        recipient_uei?: string;
        business_categories?: string[];
        location?: {
          address_line1?: string;
          city_name?: string;
          state_code?: string;
          zip5?: string;
        };
      };
    };
    const loc = json.recipient?.location;
    const hqAddress = [loc?.address_line1, [loc?.city_name, loc?.state_code].filter(Boolean).join(', '), loc?.zip5]
      .filter(Boolean)
      .join(', ');
    return {
      hqAddress,
      uei: String(json.recipient?.recipient_uei || ''),
      businessCategories: Array.isArray(json.recipient?.business_categories) ? json.recipient.business_categories : [],
    };
  } catch {
    return { hqAddress: '', uei: '', businessCategories: [] };
  }
}

/** Sync US Federal & Institutional procurement buyers winning POs for laundry pods, dishwasher tablets & bulk detergents. */
export async function runGovContractBuyersSync(
  pool: pg.Pool,
  workspaceId: string,
  maxBuyers = 15,
): Promise<{
  totalAwardsScanned: number;
  qualified: number;
  excludedGiants: number;
  brandIds: string[];
  errors: string[];
}> {
  const errors: string[] = [];
  const [podBatch, dishBatch] = await Promise.all([
    queryUsaSpendingAwards(
      {
        keywords: ['laundry pods', 'detergent pacs', 'laundry detergent', 'detergent tablet'],
        award_type_codes: ['A', 'B', 'C', 'D'],
        time_period: [{ start_date: '2022-01-01', end_date: '2026-12-31' }],
      },
      60,
    ),
    queryUsaSpendingAwards(
      {
        keywords: ['dishwasher detergent', 'dishwasher pods', 'dishwashing compound'],
        psc_codes: ['7930'],
        award_type_codes: ['A', 'B', 'C', 'D'],
        time_period: [{ start_date: '2021-01-01', end_date: '2026-12-31' }],
      },
      50,
    ),
  ]);

  const rawRecords = [...podBatch, ...dishBatch];
  const aggregated = aggregateGovContractBuyers(rawRecords);

  const existingNorms = new Set(
    (
      await pool.query<{ normalized_name: string }>(
        "SELECT normalized_name FROM brands WHERE workspace_id = $1 AND 'GOV_CONTRACT_BUYERS' = ANY(discovery_sources)",
        [workspaceId],
      )
    ).rows.map((r) => r.normalized_name),
  );

  const pending = aggregated.filter((a) => !existingNorms.has(a.normalizedName));
  const batch = (pending.length ? pending : aggregated).slice(0, maxBuyers);

  let qualified = 0;
  let excludedGiants = 0;
  const brandIds: string[] = [];

  for (const buyer of batch) {
    try {
      const giant = detectGiantParent(buyer.recipientName);
      const selfMfg = detectSelfManufacturer(buyer.recipientName);
      if (giant.isGiant || selfMfg.isSelfMfg) {
        await upsertBrandEntity(pool, workspaceId, {
          canonicalName: buyer.recipientName,
          parentCompany: giant.parent,
          icpSegment: giant.isGiant ? 'EXCLUDED_GIANT' : 'SELF_MANUFACTURER',
          discoverySource: 'GOV_CONTRACT_BUYERS',
          metadata: selfMfg.isSelfMfg ? { exclusion_reason: selfMfg.reason } : {},
        });
        excludedGiants++;
        continue;
      }

      const profile = await fetchAwardRecipientProfile(buyer.topAwardInternalId);
      const links = await resolveEntityWebsiteAndLinkedin(buyer.recipientName, 'industrial supply cleaning distributor');

      let probed = null;
      if (links.domain) {
        try {
          probed = await probeStorefrontDomain(pool, workspaceId, links.domain, {
            discoverySource: 'GOV_CONTRACT_BUYERS',
            hintBrandName: buyer.recipientName,
            icpSegmentHint: 'B_DISTRIBUTOR',
          });
        } catch {
          // distributor corporate site probe is optional
        }
      }

      if (probed?.excludedGiant) {
        excludedGiants++;
        continue;
      }

      const awardUrl = buyer.topAwardInternalId
        ? `https://www.usaspending.gov/award/${encodeURIComponent(buyer.topAwardInternalId)}`
        : 'https://www.usaspending.gov/search';

      const wholesaleCls = detectWholesaleBuyerEntity(buyer.recipientName, buyer.descriptions.join(' '));
      const metaPatch = {
        hq_address: profile.hqAddress || undefined,
        usaspending_uei: profile.uei || undefined,
        usaspending_award_usd: buyer.totalAwardUsd,
        usaspending_po_count: buyer.poCount,
        usaspending_url: awardUrl,
        buyer_kind: wholesaleCls.buyerKind || 'GOV_PROCUREMENT',
      };

      const brandId = probed?.brandId
        ? probed.brandId
        : (
            await upsertBrandEntity(pool, workspaceId, {
              canonicalName: buyer.recipientName,
              domain: links.domain,
              website: links.website,
              linkedinUrl: links.linkedinUrl,
              icpSegment: 'B_DISTRIBUTOR',
              categories: buyer.categories,
              discoverySource: 'GOV_CONTRACT_BUYERS',
              metadata: metaPatch,
            })
          ).id;

      // Ensure PO metadata & B_DISTRIBUTOR segment are preserved even when storefront probe ran first
      await pool.query(
        `UPDATE brands SET
           icp_segment = CASE WHEN icp_segment IN ('EXCLUDED_GIANT', 'SELF_MANUFACTURER') THEN icp_segment ELSE 'B_DISTRIBUTOR' END,
           metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
           updated_at = NOW()
         WHERE id = $1`,
        [brandId, JSON.stringify(metaPatch)],
      );

      const poSample = buyer.descriptions.slice(0, 3).map((d, i) => `[${buyer.awardIds[i] || 'PO'}] ${d}`).join('；');
      await upsertSignal(pool, workspaceId, brandId, {
        signalType: 'CONTRACT_PO_BUYER',
        trustTier: 'STRUCTURED_FACT',
        severityScore: buyer.totalAwardUsd >= 40_000 || buyer.poCount >= 2 ? 23 : 19,
        sampleSize: buyer.poCount,
        headline: `美国政府/机构大宗采购中标分销商（${buyer.poCount} 笔洗涤/清洁订单，合计 $${buyer.totalAwardUsd.toLocaleString('en-US')}）`,
        summary: `USAspending 官方中标档案证实「${buyer.recipientName}」持续中标美国联邦/商用洗涤剂与凝珠供货合同${
          profile.hqAddress ? `，总部位于 ${profile.hqAddress}` : ''
        }。典型中标物料：${poSample}`,
        verbatimQuotes: buyer.descriptions.slice(0, 3).map((desc, idx) => ({
          quote: `Award ${buyer.awardIds[idx] || buyer.topAwardId}: ${desc} ($${buyer.totalAwardUsd.toLocaleString('en-US')} cumulative across ${buyer.poCount} POs)`,
          url: awardUrl,
        })),
        sourceConnectorType: 'GOV_CONTRACT_BUYERS',
        sourceUrl: awardUrl,
        dedupKey: `usaspending:${buyer.normalizedName}`,
      });

      qualified++;
      brandIds.push(brandId);
    } catch (e) {
      errors.push(`${buyer.recipientName}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  return {
    totalAwardsScanned: rawRecords.length,
    qualified,
    excludedGiants,
    brandIds,
    errors,
  };
}
