import type pg from 'pg';
import { mapWithConcurrency } from '../lib/concurrency.ts';
import {
  cleanDisplayBrandName,
  detectCategoriesFromText,
  detectGiantParent,
  detectIndustrialCleaningEntity,
  detectSelfManufacturer,
  isGarbageOrGenericBrandName,
  upsertBrandEntity,
  upsertSignal,
} from '../lib/entity-gate.ts';
import { resolveEntityWebsiteAndLinkedin } from '../lib/entity-resolver.ts';
import { htmlToText, safePublicFetch, searchSearxng } from '../lib/ssrf.ts';
import { probeStorefrontDomain } from './shopify-probe.ts';

interface TrademarkLead {
  markName: string;
  ownerName: string;
  serialNo: string;
  filingDate: string;
  goodsDesc: string;
  sourceUrl: string;
}

async function discoverTrademarkiaDirect(query: string, seenSlugs: Set<string>): Promise<TrademarkLead[]> {
  const out: TrademarkLead[] = [];
  const searchUrl = `https://www.trademarkia.com/search/trademarks?query=${encodeURIComponent(query)}&country=us`;
  const res = await safePublicFetch(searchUrl, { timeoutMs: 10_000, accept: 'text/html' });
  if (res.status !== 200) return out;

  // Extract unique trademark detail URLs with 8-digit USPTO serial numbers
  const slugs = [...new Set([...res.body.matchAll(/href="(\/[a-z0-9-]+-(\d{8}))"/gi)].map((m) => m[1]))]
    .filter((s) => {
      if (seenSlugs.has(s)) return false;
      seenSlugs.add(s);
      return true;
    })
    .slice(0, 6);

  await mapWithConcurrency(slugs, 4, async (slug) => {
    const detailUrl = `https://www.trademarkia.com${slug}`;
    const serialNo = slug.match(/(\d{8})$/)?.[1] || '';
    try {
      const detail = await safePublicFetch(detailUrl, { timeoutMs: 8000, accept: 'text/html' });
      if (detail.status !== 200) return;

      const markMatch = detail.body.match(/<title>([^|<]+?)\s+Trademark/i)?.[1]?.trim()
        || slug.replace(/^\//, '').replace(/-\d{8}$/, '').replace(/-/g, ' ').toUpperCase();
      const text = htmlToText(detail.body);

      const ownerMatch =
        text.match(/Owned by\s+([A-Z0-9][A-Za-z0-9\s.,&'/-]{2,65}?)(?:,\s*a\s+|\s+based\s+|\.\s+The\s+trademark)/i)?.[1]?.trim() ||
        detail.body.match(/"name"\s*:\s*"Trademarks owned by ([^"]+)"/i)?.[1]?.trim() ||
        '';
      if (!ownerMatch) return;

      // Strictly require Class 003 AND laundry/dishwasher/detergent/scent goods scope so moving/software marks (PODS, TSheets) never leak in
      const isLaundryClass003 =
        /\b(?:class\s*003|003\b|cosmetics\s+and\s+cleaning)/i.test(text) &&
        /\b(?:laundry\s+(?:detergent|pods?|pacs?|sheets?|booster)|dishwasher\s+(?:detergent|pods?|tablets?)|detergent\s+pods?|scent\s+booster)\b/i.test(text);
      if (!isLaundryClass003) return;

      const filingDate = text.match(/\b(?:Filed|Filing Date)\s*:?\s*([A-Z][a-z]{2}\s+\d{1,2},\s+20\d{2}|\d{4}-\d{2}-\d{2})/i)?.[1] || '';
      // Skip stale trademarks older than 3 years (we want active pre-launch / expansion windows)
      if (filingDate) {
        const parsedTs = Date.parse(filingDate);
        if (Number.isFinite(parsedTs) && Date.now() - parsedTs > 3 * 365 * 86_400_000) {
          return;
        }
      }
      const isIntentToUse = /\b(1b|intent[- ]to[- ]use)\b/i.test(text);
      const goodsSnippet =
        text.match(/(?:Goods and Services|Covers|Class 003)[^.\n]{10,280}/i)?.[0] ||
        text.match(/laundry[^.\n]{0,180}/i)?.[0] ||
        query;

      out.push({
        markName: markMatch,
        ownerName: ownerMatch,
        serialNo,
        filingDate: isIntentToUse && filingDate ? `${filingDate} (1B ITU)` : filingDate,
        goodsDesc: goodsSnippet,
        sourceUrl: detailUrl,
      });
    } catch {
      // skip individual trademark fetch failure
    }
  });
  return out;
}

export async function runUsptoTrademarkSync(
  pool: pg.Pool,
  workspaceId: string,
  maxLeads = 10,
): Promise<{ discovered: number; qualified: number; excludedGiants: number; brandIds: string[]; errors: string[] }> {
  const leads = new Map<string, TrademarkLead>();
  const errors: string[] = [];

  // 1. Direct Trademarkia US Class 003 structured HTML/JSON-LD extraction (parallel + slug deduplicated)
  const seenSlugs = new Set<string>();
  await Promise.all(
    ['laundry pods', 'laundry sheets', 'dishwasher pods'].map(async (term) => {
      try {
        const found = await discoverTrademarkiaDirect(term, seenSlugs);
        for (const lead of found) {
          const key = `${lead.ownerName.toLowerCase()}::${lead.serialNo}`;
          if (!leads.has(key)) leads.set(key, lead);
        }
      } catch (e) {
        errors.push(`Trademarkia (${term}): ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
  );

  // 2. Best-effort SearXNG supplement if Trademarkia returned fewer than 4 leads
  if (leads.size < 4) {
    try {
      const hits = await searchSearxng('site:trademarkia.com "003" "laundry pods" OR "laundry sheets" 2025 OR 2026', 8);
      for (const hit of hits) {
        const serialNo = hit.url.match(/(\d{8})/)?.[1] || '';
        const owner = hit.title.match(/^([^:]+):\s*details/i)?.[1]?.trim() || hit.title.replace(/\s*Trademark.*$/i, '').trim();
        if (!owner) continue;
        const key = `${owner.toLowerCase()}::${serialNo || owner.toLowerCase()}`;
        if (!leads.has(key)) {
          leads.set(key, {
            markName: owner,
            ownerName: owner,
            serialNo,
            filingDate: '',
            goodsDesc: hit.content,
            sourceUrl: hit.url,
          });
        }
      }
    } catch (e) {
      errors.push(`SearXNG supplement: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  let discovered = 0;
  let qualified = 0;
  let excludedGiants = 0;
  const brandIds: string[] = [];

  await mapWithConcurrency([...leads.values()].slice(0, maxLeads), 4, async (lead) => {
    try {
      discovered++;
      const giant = detectGiantParent(`${lead.markName} ${lead.ownerName}`);
      const selfMfg = detectSelfManufacturer(`${lead.markName} ${lead.ownerName}`);
      const industrial = detectIndustrialCleaningEntity(lead.ownerName, lead.goodsDesc);
      if (giant.isGiant || selfMfg.isSelfMfg || industrial.isIndustrial) {
        await upsertBrandEntity(pool, workspaceId, {
          canonicalName: lead.markName,
          aliases: [lead.ownerName],
          parentCompany: giant.parent,
          icpSegment: giant.isGiant ? 'EXCLUDED_GIANT' : selfMfg.isSelfMfg ? 'SELF_MANUFACTURER' : 'REJECTED',
          discoverySource: 'USPTO_TRADEMARK_MONITOR',
          metadata: selfMfg.isSelfMfg
            ? { exclusion_reason: selfMfg.reason }
            : industrial.isIndustrial
              ? { exclusion_reason: industrial.reason }
              : {},
        });
        excludedGiants++;
        return;
      }

      let links = await resolveEntityWebsiteAndLinkedin(lead.ownerName, 'laundry detergent');
      if (!links.domain && lead.markName !== lead.ownerName && !isGarbageOrGenericBrandName(lead.markName).isGarbage) {
        links = await resolveEntityWebsiteAndLinkedin(lead.markName, 'laundry detergent');
      }
      const cats = detectCategoriesFromText(`${lead.markName} ${lead.goodsDesc}`);
      // Prefer the cleaned owner brand name when the trademark wordmark is a descriptive category phrase
      // (e.g. "LAUNDRY DETERGENT SHEETS PRO" owned by "Uproot Lint LLC" or "W HOME LAUNDRY PODS" owned by "WBM").
      const descriptiveMark =
        isGarbageOrGenericBrandName(lead.markName).isGarbage ||
        /\b(?:laundry\s+(?:detergent\s+)?(?:pods?|sheets?|pacs?)|dishwasher\s+(?:pods?|tablets?)|scent\s+boosters?)\b/i.test(lead.markName);
      const preferredBrandName =
        descriptiveMark && lead.ownerName ? cleanDisplayBrandName(lead.ownerName, links.domain) : lead.markName;

      let probed = null;
      if (links.domain) {
        try {
          probed = await probeStorefrontDomain(pool, workspaceId, links.domain, {
            discoverySource: 'USPTO_TRADEMARK_MONITOR',
            hintBrandName: preferredBrandName,
          });
        } catch {
          // pre-launch trademark may not have storefront yet
        }
      }
      if (probed?.excludedGiant) {
        excludedGiants++;
        return;
      }

      const brandId = probed?.brandId
        ? probed.brandId
        : (
            await upsertBrandEntity(pool, workspaceId, {
              canonicalName: preferredBrandName,
              aliases: [lead.ownerName, lead.markName],
              domain: links.domain,
              website: links.website,
              linkedinUrl: links.linkedinUrl,
              icpSegment: 'A2_ADJACENT',
              categories: cats.length ? cats : ['LAUNDRY_PODS'],
              discoverySource: 'USPTO_TRADEMARK_MONITOR',
              metadata: {
                uspto_serial: lead.serialNo,
                trademark_owner: lead.ownerName,
                trademark_wordmark: lead.markName,
                filing_date: lead.filingDate,
              },
            })
          ).id;

      await upsertSignal(pool, workspaceId, brandId, {
        signalType: 'TRADEMARK_FILING',
        trustTier: 'STRUCTURED_FACT',
        severityScore: 20,
        sampleSize: 1,
        headline: `USPTO 第 003 类家清商标动态：「${lead.markName}」(主体 ${lead.ownerName}${lead.serialNo ? ` · #${lead.serialNo}` : ''})`,
        summary: `注册商品范围：${lead.goodsDesc.slice(0, 350)}${lead.filingDate ? `（日期：${lead.filingDate}）` : ''}。新品上市前找厂打样窗口期。`,
        verbatimQuotes: [
          {
            quote: `Mark: ${lead.markName} | Serial: #${lead.serialNo || 'N/A'} | Owner: ${lead.ownerName} | Goods: ${lead.goodsDesc.slice(0, 180)}`,
            url: lead.sourceUrl,
          },
        ],
        sourceConnectorType: 'USPTO_TRADEMARK_MONITOR',
        sourceUrl: lead.sourceUrl,
        dedupKey: `tm:${lead.serialNo || lead.markName}`,
      });

      qualified++;
      brandIds.push(brandId);
    } catch (e) {
      errors.push(`${lead.markName}: ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  return { discovered, qualified, excludedGiants, brandIds, errors };
}
