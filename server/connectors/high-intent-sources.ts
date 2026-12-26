import type pg from 'pg';
import { scanCandidates } from '../lib/discovery.ts';
import {
  cleanDisplayBrandName,
  detectCategoriesFromText,
  detectGiantParent,
  detectIndustrialCleaningEntity,
  detectSelfManufacturer,
  isGarbageOrGenericBrandName,
  normalizeCompanyName,
  upsertBrandEntity,
  upsertSignal,
  upsertSku,
} from '../lib/entity-gate.ts';
import { isBrowserFetchEnabled, safeBrowserRender } from '../lib/browser-fetch.ts';
import { resolveEntityWebsiteAndLinkedin } from '../lib/entity-resolver.ts';
import { safePublicFetch, searchSearxng } from '../lib/ssrf.ts';
import {
  callAisaDataForSeo,
  getAisaAmazonCredentials,
  reconcileReservedBudget,
  reserveBudget,
  validateAmazonProductCandidate,
} from './dataforseo.ts';
import { parseGoogleNewsRssItems } from './emerging-sources.ts';
import { probeStorefrontDomain } from './shopify-probe.ts';

// ============================================================================
// 1. META AD LIBRARY SCALING RADAR (Active Ad Count & Paid Scaling Proof)
// ============================================================================

export interface MetaAdSignalParsed {
  activeAdCount: number | null;
  pageId: string;
  sampleUrl: string;
  excerpt: string;
}

const META_FAQ_NOISE_RE =
  /what\s+is\s+the\s+meta\s+ad\s+library|what\s+ads\s+are\s+in\s+the\s+ad\s+library|ads\s+about\s+social\s+issues,\s*elections\s+or\s+politics|system\s+status/i;

function buildLiveMetaAdLibraryUrl(displayName: string, pageId?: string): string {
  if (pageId && /^\d{6,20}$/.test(pageId)) {
    return `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&view_all_page_id=${pageId}&search_type=page&media_type=all`;
  }
  return `https://www.facebook.com/ads/library/?active_status=active&ad_type=all&country=US&q=${encodeURIComponent(displayName)}&search_type=keyword_unordered`;
}

function doesMetaHitMatchBrand(hit: { title: string; url: string; content: string }, displayName: string, domain?: string | null): boolean {
  const cleanBrand = displayName.trim();
  const alnumBrand = cleanBrand.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (alnumBrand.length < 3) return false;
  const domStem = (domain || '').replace(/^www\./i, '').split('.')[0]?.toLowerCase().replace(/[^a-z0-9]/g, '') || '';

  // Reject generic Meta Ad Library homepage / FAQ hits
  if (META_FAQ_NOISE_RE.test(`${hit.title} ${hit.content}`)) return false;
  if (/^https?:\/\/(?:www\.)?facebook\.com\/ads\/library\/?$/i.test(hit.url.trim())) return false;

  // If title explicitly names an advertiser (`Ad Library - Foo Bar`), require it to match our brand
  const titleAdvMatch = hit.title.match(/Ad\s+Library\s*[-–—]\s*([^|—–]+)/i);
  if (titleAdvMatch) {
    const advAlnum = titleAdvMatch[1].toLowerCase().replace(/[^a-z0-9]/g, '');
    if (advAlnum && !advAlnum.includes(alnumBrand) && !alnumBrand.includes(advAlnum) && (!domStem || !advAlnum.includes(domStem))) {
      return false;
    }
  }

  // If URL carries a `q=` param for a completely different domain/brand (e.g. q=ridge-global.com), reject
  const qMatch = hit.url.match(/[?&]q=([^&]+)/i);
  if (qMatch) {
    const decodedQ = decodeURIComponent(qMatch[1]).toLowerCase().replace(/[^a-z0-9]/g, '');
    if (decodedQ && !decodedQ.includes(alnumBrand) && !alnumBrand.includes(decodedQ) && (!domStem || !decodedQ.includes(domStem))) {
      return false;
    }
  }

  const hayAlnum = `${hit.title} ${hit.content}`.toLowerCase().replace(/[^a-z0-9]/g, '');
  return hayAlnum.includes(alnumBrand) || (domStem.length >= 4 && hayAlnum.includes(domStem));
}

/** Pure parser extracting verified numeric active ad volume from Meta Ad Library HTML/JSON (never fabricates counts). */
export function parseMetaAdLibrarySignals(
  htmlOrSnippets: string,
  fallbackUrl: string,
): MetaAdSignalParsed | null {
  const text = String(htmlOrSnippets || '');
  if (!text.trim() || META_FAQ_NOISE_RE.test(text)) return null;

  const countPatterns = [
    /"total_count"\s*:\s*(\d{1,5})/i,
    /"ad_archive_count"\s*:\s*(\d{1,5})/i,
    /~?\s*(\d{1,3}(?:,\d{3})+|\d{1,5})\s+(?:active\s+)?(?:results?|ads?)\b/i,
    /\b(\d{1,3}(?:,\d{3})+|\d{1,5})\s+ads?\s+(?:active|running|use\s+this\s+creative)/i,
  ];
  let bestCount = 0;
  for (const re of countPatterns) {
    const m = text.match(re);
    if (m) {
      const n = Number(m[1].replace(/,/g, ''));
      if (Number.isFinite(n) && n > bestCount && n < 50_000) bestCount = n;
    }
  }

  const archiveIds = new Set([...text.matchAll(/"ad_archive_id"\s*:\s*"(\d{8,})"/g)].map((m) => m[1]));
  if (archiveIds.size > bestCount) bestCount = archiveIds.size;

  const pageId =
    text.match(/view_all_page_id=(\d{6,20})/i)?.[1] ||
    text.match(/"page_id"\s*:\s*"(\d{6,20})"/i)?.[1] ||
    text.match(/"pageID"\s*:\s*"(\d{6,20})"/i)?.[1] ||
    '';

  if (bestCount < 2) return null;
  return {
    activeAdCount: bestCount,
    pageId,
    sampleUrl: fallbackUrl,
    excerpt: `Meta Ad Library US active ads detected: ~${bestCount} active creatives`,
  };
}

/**
 * Pure parser selecting strictly brand-matched Meta Ad Library hits and converting fragile expired `?id=`
 * permalinks into always-live Page ID or Keyword Search URLs (so clicking never shows "Ad isn't in the Ad Library").
 */
export function parseMetaAdLibrarySearchHits(
  hits: Array<{ title: string; url: string; content: string }>,
  displayName: string,
  domain?: string | null,
): MetaAdSignalParsed | null {
  const matched = hits.filter(
    (h) => /facebook\.com\/ads\/library/i.test(h.url) && doesMetaHitMatchBrand(h, displayName, domain),
  );
  if (matched.length === 0) return null;

  // Prefer a hit carrying an explicit advertiser `view_all_page_id`
  let pageId = '';
  for (const h of matched) {
    const pm = h.url.match(/view_all_page_id=(\d{6,20})/i);
    if (pm) {
      pageId = pm[1];
      break;
    }
  }

  // Always build a LIVE Ad Library URL (Page ID or active keyword search), never a single expired `?id=` ad permalink
  const liveUrl = buildLiveMetaAdLibraryUrl(displayName, pageId);
  const combinedText = matched.map((h) => `${h.title} ${h.content}`).join('\n');
  const numeric = parseMetaAdLibrarySignals(combinedText, liveUrl);

  // Extract a clean non-boilerplate excerpt
  const bestHit = matched.find((h) => h.url.includes('view_all_page_id=')) || matched[0];
  const cleanSnippet = bestHit.content
    .replace(/Turn off the ad blocker[^.]*\./gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  // Require either a verified Page ID OR an explicit ad count (not just an empty boilerplate search stub)
  if (!pageId && !numeric?.activeAdCount) {
    return null;
  }

  return {
    activeAdCount: numeric?.activeAdCount ?? null,
    pageId,
    sampleUrl: liveUrl,
    excerpt:
      numeric?.activeAdCount
        ? `Meta Ad Library (${displayName}${pageId ? ` · Page #${pageId}` : ''}): 命中 ${numeric.activeAdCount} 条相关投放创意`
        : `Meta Ad Library 官方广告主主页已定位 (${displayName} · Page #${pageId})${cleanSnippet ? ` — ${cleanSnippet.slice(0, 140)}` : ''}`,
  };
}

/** Single-brand Meta Ad Library live probe (L1 HTTP → L2 CloakBrowser render → L3 SearXNG index). */
export async function enrichBrandMetaAdLibrary(
  pool: pg.Pool,
  workspaceId: string,
  brand: { id: string; canonicalName: string; domain?: string | null },
): Promise<{ matched: boolean; activeAdCount: number | null; pageId: string; usedBrowser: boolean; error?: string }> {
  const displayName = cleanDisplayBrandName(brand.canonicalName, brand.domain || null);
  const liveSearchUrl = buildLiveMetaAdLibraryUrl(displayName);
  let parsed: MetaAdSignalParsed | null = null;
  let usedBrowser = false;

  // A. Direct public Ad Library HTTP check (fast L1)
  try {
    const res = await safePublicFetch(liveSearchUrl, { timeoutMs: 7000, accept: 'text/html' });
    if (res.status === 200) {
      parsed = parseMetaAdLibrarySignals(res.body, liveSearchUrl);
    }
  } catch {
    // Meta typically requires JS rendering; fall through to L2 browser / L3 search index
  }

  // B. L2 CloakBrowser live JS render for exact active ad count
  if (!parsed && isBrowserFetchEnabled()) {
    const rendered = await safeBrowserRender(liveSearchUrl, {
      waitUntil: 'domcontentloaded',
      timeoutMs: 22_000,
      settleMs: 3200,
      scrollSteps: 1,
    });
    if (rendered) {
      const combined = `${rendered.text}\n${rendered.html}`;
      const browserParsed = parseMetaAdLibrarySignals(combined, rendered.finalUrl || liveSearchUrl);
      if (browserParsed) {
        parsed = {
          ...browserParsed,
          sampleUrl: buildLiveMetaAdLibraryUrl(displayName, browserParsed.pageId || undefined),
        };
        usedBrowser = true;
      }
    }
  }

  // C. L3 Strict search-index lookup preferring advertiser `view_all_page_id`
  if (!parsed) {
    try {
      const hits = await searchSearxng(
        `site:facebook.com/ads/library "${displayName}" ("view_all_page_id" OR "ads use this creative" OR "Ad Library - ${displayName}")`,
        6,
      );
      parsed = parseMetaAdLibrarySearchHits(hits, displayName, brand.domain || null);
    } catch (e) {
      return {
        matched: false,
        activeAdCount: null,
        pageId: '',
        usedBrowser,
        error: `Meta Ad Library (${displayName}): ${e instanceof Error ? e.message : String(e)}`,
      };
    }

    // If SearXNG resolved an exact Page ID without numeric count, upgrade via 1 targeted L2 CloakBrowser render
    if (parsed && parsed.pageId && parsed.activeAdCount === null && isBrowserFetchEnabled()) {
      const pageUrl = buildLiveMetaAdLibraryUrl(displayName, parsed.pageId);
      const rendered = await safeBrowserRender(pageUrl, {
        waitUntil: 'domcontentloaded',
        timeoutMs: 22_000,
        settleMs: 3200,
        scrollSteps: 1,
      });
      if (rendered) {
        const liveCount = parseMetaAdLibrarySignals(`${rendered.text}\n${rendered.html}`, pageUrl);
        if (liveCount?.activeAdCount) {
          parsed = {
            activeAdCount: liveCount.activeAdCount,
            pageId: parsed.pageId,
            sampleUrl: pageUrl,
            excerpt: `Meta Ad Library live (${displayName} · Page #${parsed.pageId}): ${liveCount.activeAdCount} active creatives`,
          };
          usedBrowser = true;
        }
      }
    }
  }

  if (!parsed) {
    return { matched: false, activeAdCount: null, pageId: '', usedBrowser };
  }

  const adCount = parsed.activeAdCount;
  const isHighVelocity = adCount !== null && adCount >= 15;
  await pool.query(
    `UPDATE brands SET
       metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
       updated_at = NOW()
     WHERE id = $1`,
    [
      brand.id,
      JSON.stringify({
        ...(adCount !== null ? { meta_active_ads: adCount } : {}),
        ...(parsed.pageId ? { meta_page_id: parsed.pageId } : {}),
        meta_ad_library_url: parsed.sampleUrl,
        ...(usedBrowser ? { meta_browser_verified: true } : {}),
      }),
    ],
  );

  await upsertSignal(pool, workspaceId, brand.id, {
    signalType: 'AD_SCALING_MOMENTUM',
    trustTier: usedBrowser && adCount !== null ? 'STRUCTURED_FACT' : 'AGGREGATED_SIGNAL',
    severityScore: isHighVelocity ? 23 : adCount !== null ? 19 : 17,
    sampleSize: adCount ?? 1,
    headline: isHighVelocity
      ? `Meta Ad Library 强放量投放中（实测 ${adCount} 条美国活跃广告，现金流充沛且需防断货二供）`
      : adCount !== null
        ? `Meta Ad Library 持续投放获客中（实测命中 ${adCount} 条创意广告）`
        : `Meta Ad Library 已核实官方广告主主页 (Page #${parsed.pageId})，支持一键查看实时在投素材`,
    summary: `已为「${displayName}」定位实时可访问的 Meta Ad Library 广告主/检索入口${usedBrowser ? '（已通过 CloakBrowser 实时渲染核验）' : '（已过滤失效单条广告链接）'}，便于核验当前买量节奏。`,
    verbatimQuotes: [{ quote: parsed.excerpt, url: parsed.sampleUrl }],
    sourceConnectorType: 'META_AD_LIBRARY_RADAR',
    sourceUrl: parsed.sampleUrl,
    dedupKey: `meta-ads:${brand.id}`,
  });

  return { matched: true, activeAdCount: adCount, pageId: parsed.pageId, usedBrowser };
}

export async function runMetaAdLibraryRadar(
  pool: pg.Pool,
  workspaceId: string,
  maxBrands = 14,
): Promise<{ discovered: number; qualified: number; excludedGiants: number; brandIds: string[]; errors: string[] }> {
  const errors: string[] = [];
  const brandIds: string[] = [];
  let discovered = 0;
  let qualified = 0;
  let excludedGiants = 0;

  // Target active A1/A2 brands that don't yet have an AD_SCALING_MOMENTUM signal
  const targets = await pool.query<{
    id: string;
    canonical_name: string;
    normalized_domain: string | null;
    icp_segment: string;
  }>(
    `SELECT b.id, b.canonical_name, b.normalized_domain, b.icp_segment
     FROM opportunities o
     JOIN brands b ON b.id = o.brand_id
     WHERE o.workspace_id = $1 AND o.status <> 'DISQUALIFIED'
       AND b.icp_segment IN ('A1_NATIVE', 'A2_ADJACENT')
       AND NOT EXISTS (
         SELECT 1 FROM commercial_signals s
         WHERE s.workspace_id = $1 AND s.brand_id = b.id AND s.signal_type = 'AD_SCALING_MOMENTUM'
       )
     ORDER BY o.total_score DESC
     LIMIT $2`,
    [workspaceId, maxBrands],
  );

  for (const b of targets.rows) {
    discovered++;
    const res = await enrichBrandMetaAdLibrary(pool, workspaceId, {
      id: b.id,
      canonicalName: b.canonical_name,
      domain: b.normalized_domain,
    });
    if (res.error) errors.push(res.error);
    if (res.matched) {
      qualified++;
      brandIds.push(b.id);
    }
  }

  return { discovered, qualified, excludedGiants, brandIds, errors };
}

// ============================================================================
// 2. HIRING INTENT RADAR (Supply Chain / Sourcing / Packaging Roles on ATS)
// ============================================================================

export interface HiringIntentHitParsed {
  companyName: string;
  roleTitle: string;
  atsPlatform: 'GREENHOUSE' | 'LEVER' | 'ASHBY' | 'LINKEDIN_JOBS';
  canonicalUrl: string;
}

const TARGET_HIRING_ROLE_RE =
  /\b(supply\s+chain|sourcing|procurement|purchasing|packaging\s+(?:engineer|manager|director|lead)|product\s+development|formulation|chemist|manufacturing\s+(?:manager|director|operations)|operations\s+(?:manager|director|vp))\b/i;

const NOISE_HIRING_COMPANY_RE =
  /\b(staffing|recruiting|recruiters|talent|logistics|freight|trucking|hospital|health\s*system|medical|clinic|university|school|bank|insurance|software|saas|seo|analytics|google\s+trends|fintech|crypto|edtech|k12|k-12|ai\s+platform|data\s+platform|cloud|cyber|defense|aerospace|construction|restaurant|robotics?|robots?|electronics|semiconductor|minerals?|mining|oil\s*&?\s*gas|energy|solar|automotive|battery|marketing\s+agency)\b/i;

const NOISE_HIRING_ROLE_RE =
  /\b(intern|internship|co-?op|custodian|janitor|general\s+labor|warehouse\s+associate|forklift|driver|electronics|hardware|firmware|mechanical\s+engineer|software|product\s+operations|revenue\s+operations|sales\s+operations|marketing\s+operations|people\s+operations|hr\s+operations|it\s+operations|business\s+operations|customer\s+operations|security\s+operations|dev\s*ops)\b/i;

const PHYSICAL_CPG_HIRING_CONTEXT_RE =
  /\b(laundry|detergent|dishwasher|cleaning\s+products?|home\s*care|household|home\s+fragrance|fabric\s+care|personal\s+care|consumer\s+packaged|cpg|co-?man(?:ufacturer)?|contract\s+manufactur|formulation|skus?\b|packaging\s+engineer)\b/i;

/** Pure parser extracting brand & high-intent supply-chain/packaging job openings from Greenhouse/Lever/Ashby/LinkedIn hits. */
export function parseHiringIntentHit(
  hit: { title: string; url: string; content: string },
  expectedBrandName?: string,
): HiringIntentHitParsed | null {
  const url = hit.url.trim();
  const title = hit.title.trim();
  const combined = `${title} ${hit.content}`;
  if (NOISE_HIRING_COMPANY_RE.test(combined)) return null;

  let atsPlatform: HiringIntentHitParsed['atsPlatform'] | null = null;
  let companyName = '';
  let roleTitle = title;

  const ghMatch = url.match(/^https?:\/\/(?:boards|job-boards)\.greenhouse\.io\/([a-z0-9_-]+)\/jobs\/\d+/i);
  const leverMatch = url.match(/^https?:\/\/jobs\.lever\.co\/([a-z0-9_-]+)\/[a-z0-9-]+/i);
  const ashbyMatch = url.match(/^https?:\/\/jobs\.ashbyhq\.com\/([a-z0-9._-]+)\/[a-z0-9-]+/i);
  const liJobMatch = url.match(/^https?:\/\/(?:[a-z]+\.)?linkedin\.com\/jobs\/view\/[^/?#]+/i);

  if (ghMatch) {
    atsPlatform = 'GREENHOUSE';
    companyName =
      title.match(/\bat\s+([A-Z][A-Za-z0-9\s&'.-]{2,40}?)(?:\s*[-|]|$)/)?.[1]?.trim() ||
      ghMatch[1].replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    roleTitle = title.replace(/^Job Application for\s+/i, '').replace(/\s+at\s+.*$/i, '').trim();
  } else if (leverMatch) {
    atsPlatform = 'LEVER';
    companyName =
      title.split(/\s*[-–—|]\s*/)[0]?.trim() ||
      leverMatch[1].replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    roleTitle = title.split(/\s*[-–—|]\s*/).slice(1).join(' - ').trim() || title;
  } else if (ashbyMatch) {
    atsPlatform = 'ASHBY';
    companyName =
      title.match(/@\s*([A-Z][A-Za-z0-9\s&'.-]{2,40})/)?.[1]?.trim() ||
      ashbyMatch[1].replace(/[-_]+/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
    roleTitle = title.replace(/@.*$/, '').trim();
  } else if (liJobMatch) {
    atsPlatform = 'LINKEDIN_JOBS';
    const m = title.match(/^([A-Z][A-Za-z0-9\s&'.-]{2,40}?)\s+hiring\s+(.+?)(?:\s+in\s+|\s*\||$)/i);
    if (!m) return null;
    companyName = m[1].trim();
    roleTitle = m[2].trim();
  } else {
    return null;
  }

  // Strictly verify the job TITLE itself is a decision-level supply-chain/sourcing/packaging/product-dev role (never janitor/intern/electronics)
  if (!TARGET_HIRING_ROLE_RE.test(roleTitle) || NOISE_HIRING_ROLE_RE.test(roleTitle)) return null;

  companyName = companyName.replace(/\s*\|\s*.*$/, '').trim();
  if (!companyName || companyName.length < 3 || companyName.length > 50) return null;
  if (NOISE_HIRING_COMPANY_RE.test(companyName)) return null;
  if (detectGiantParent(companyName).isGiant || detectSelfManufacturer(companyName).isSelfMfg) return null;

  // When monitoring an existing brand, require the ATS company name or URL slug to strictly match that brand
  if (expectedBrandName) {
    const expAlnum = expectedBrandName.toLowerCase().replace(/[^a-z0-9]/g, '');
    const compAlnum = companyName.toLowerCase().replace(/[^a-z0-9]/g, '');
    const slugAlnum = (ghMatch?.[1] || leverMatch?.[1] || ashbyMatch?.[1] || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const matchesExpected =
      (compAlnum && (compAlnum.includes(expAlnum) || expAlnum.includes(compAlnum))) ||
      (slugAlnum && (slugAlnum.includes(expAlnum) || expAlnum.includes(slugAlnum)));
    if (!matchesExpected) return null;
  }

  return {
    companyName,
    roleTitle: roleTitle.slice(0, 120),
    atsPlatform,
    canonicalUrl: url.split('?')[0],
  };
}

export async function runHiringIntentRadar(
  pool: pg.Pool,
  workspaceId: string,
  maxLeads = 14,
) {
  const errors: string[] = [];
  const brandIds: string[] = [];
  const seen = new Set<string>();
  let discovered = 0;
  const candidates: { parsed: HiringIntentHitParsed; hit: { title: string; content: string }; key: string }[] = [];
  let excludedGiants = 0;

  const discoveryQueries = [
    '(site:boards.greenhouse.io OR site:jobs.lever.co OR site:jobs.ashbyhq.com) ("Supply Chain" OR "Sourcing" OR "Packaging") ("laundry" OR "cleaning" OR "home care" OR "detergent")',
    '(site:boards.greenhouse.io OR site:jobs.lever.co OR site:jobs.ashbyhq.com) ("Product Development" OR "Procurement" OR "Operations") ("home fragrance" OR "cleaning" OR "household" OR "laundry")',
    'site:linkedin.com/jobs/view ("Supply Chain" OR "Sourcing" OR "Packaging") ("laundry" OR "detergent" OR "clean home" OR "home fragrance") -P&G -Henkel -Unilever -Clorox',
  ];

  // Also check top 5 existing workspace brands directly for open supply-chain / packaging roles
  const topExisting = await pool.query<{ id: string; canonical_name: string; normalized_domain: string | null }>(
    `SELECT b.id, b.canonical_name, b.normalized_domain
     FROM opportunities o
     JOIN brands b ON b.id = o.brand_id
     WHERE o.workspace_id = $1 AND o.status <> 'DISQUALIFIED' AND b.icp_segment IN ('A1_NATIVE', 'A2_ADJACENT')
       AND NOT EXISTS (SELECT 1 FROM commercial_signals s WHERE s.workspace_id = $1 AND s.brand_id = b.id AND s.signal_type = 'HIRING_SUPPLY_CHAIN')
     ORDER BY o.total_score DESC LIMIT 5`,
    [workspaceId],
  );

  for (const b of topExisting.rows) {
    const clean = cleanDisplayBrandName(b.canonical_name, b.normalized_domain);
    try {
      const hits = await searchSearxng(
        `(site:boards.greenhouse.io OR site:jobs.lever.co OR site:jobs.ashbyhq.com OR site:linkedin.com/jobs) "${clean}" ("Supply Chain" OR "Sourcing" OR "Packaging" OR "Procurement" OR "Product Development")`,
        4,
      );
      for (const h of hits) {
        const parsed = parseHiringIntentHit(h, clean);
        if (!parsed) continue;
        discovered++;
        await upsertSignal(pool, workspaceId, b.id, {
          signalType: 'HIRING_SUPPLY_CHAIN',
          trustTier: 'STRUCTURED_FACT',
          severityScore: 23,
          sampleSize: 1,
          headline: `正在招聘供应链/包装关键岗位「${parsed.roleTitle}」(${parsed.atsPlatform})，处于扩品/换厂活跃窗口`,
          summary: `${clean} 在 ${parsed.atsPlatform} 公开招聘「${parsed.roleTitle}」，通常意味着正在扩充 SKU 产线或引入新 OEM/ODM 供应商。`,
          verbatimQuotes: [{ quote: `[${parsed.atsPlatform}] ${parsed.roleTitle} — ${h.content.slice(0, 180)}`, url: parsed.canonicalUrl }],
          sourceConnectorType: 'HIRING_INTENT_RADAR',
          sourceUrl: parsed.canonicalUrl,
          dedupKey: `hiring:${b.id}:${parsed.roleTitle.toLowerCase().slice(0, 40)}`,
        });
        brandIds.push(b.id);
        break;
      }
    } catch (e) {
      errors.push(`Hiring check (${clean}): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  for (const q of discoveryQueries) {
    try {
      const hits = await searchSearxng(q, 8);
      for (const hit of hits) {
        const parsed = parseHiringIntentHit(hit);
        if (!parsed) continue;
        const key = parsed.companyName.toLowerCase().replace(/[^a-z0-9]/g, '');
        if (!key || seen.has(key)) continue;
        seen.add(key);
        discovered++;

        if (detectIndustrialCleaningEntity(parsed.companyName, hit.content).isIndustrial) {
          excludedGiants++;
          continue;
        }

        // Mode B (new company discovery) requires physical CPG/home-care context in the job snippet
        // so SaaS/SEO/tech companies (e.g. Glimpse Product Operations Manager) can never be created as brands
        if (!PHYSICAL_CPG_HIRING_CONTEXT_RE.test(`${hit.title} ${hit.content}`)) {
          continue;
        }

        candidates.push({ parsed, hit, key });
      }
    } catch (e) {
      errors.push(`Hiring query: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const batch = await scanCandidates(pool, workspaceId, 'HIRING_INTENT_RADAR', candidates, maxLeads, errors,
    ({ parsed }) => ({ key: parsed.canonicalUrl, name: parsed.companyName }),
    async ({ parsed, hit, key }) => {
      const resolved = await resolveEntityWebsiteAndLinkedin(parsed.companyName, 'home care cleaning fragrance brand');
      let brandId = '';
      let created = false;
      if (resolved.domain) {
        const probed = await probeStorefrontDomain(pool, workspaceId, resolved.domain, {
          discoverySource: 'HIRING_INTENT_RADAR',
          hintBrandName: parsed.companyName,
        });
        if (probed?.excludedGiant) {
          excludedGiants++;
          return;
        }
        if (probed) {
          if (probed.icpSegment === 'REJECTED') return;
          brandId = probed.brandId;
          created = probed.created;
        }
      }

      // Only fall back to creating a brand without storefront confirmation when explicit cleaning/laundry category terms appear
      const cats = detectCategoriesFromText(`${hit.title} ${hit.content}`);
      if (!brandId && cats.length === 0) {
        return;
      }
      if (!brandId) {
        const up = await upsertBrandEntity(pool, workspaceId, {
          canonicalName: parsed.companyName,
          domain: resolved.domain,
          website: resolved.website,
          linkedinUrl: resolved.linkedinUrl,
          icpSegment: 'A1_NATIVE',
          categories: cats,
          discoverySource: 'HIRING_INTENT_RADAR',
        });
        if (['EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'REJECTED'].includes(up.icpSegment)) {
          excludedGiants++;
          return;
        }
        brandId = up.id;
        created = up.created;
      }

      await upsertSignal(pool, workspaceId, brandId, {
        signalType: 'HIRING_SUPPLY_CHAIN',
        trustTier: 'STRUCTURED_FACT',
        severityScore: 23,
        sampleSize: 1,
        headline: `正在招聘供应链/包装岗位「${parsed.roleTitle}」(${parsed.atsPlatform})，强烈扩产/换厂信号`,
        summary: `${parsed.companyName} 正在招聘「${parsed.roleTitle}」，说明供应链与包材团队正在扩张，是 OEM/ODM 工厂建联的高意向窗口。`,
        verbatimQuotes: [{ quote: `[${parsed.atsPlatform}] ${parsed.companyName}: ${parsed.roleTitle} | ${hit.content.slice(0, 180)}`, url: parsed.canonicalUrl }],
        sourceConnectorType: 'HIRING_INTENT_RADAR',
        sourceUrl: parsed.canonicalUrl,
        dedupKey: `hiring:${key}:${parsed.roleTitle.toLowerCase().slice(0, 40)}`,
      });

      return { id: brandId, created };
    });
  batch.filtered += discovered - candidates.length - brandIds.length;
  batch.brandIds.push(...brandIds);
  return { ...batch, discovered, qualified: batch.brandIds.length, excludedGiants, errors };
}

// ============================================================================
// 3. TRADE SHOW EXHIBITORS (PLMA / ISSA / NY NOW) + AMAZON NEW RELEASES SURGE
// ============================================================================

export interface TradeShowOrNewReleaseParsed {
  brandName: string;
  signalType: 'TRADE_SHOW_BUYER' | 'AMAZON_NEW_RELEASE_SURGE';
  channelLabel: string;
  sourceUrl: string;
  snippet: string;
  asin?: string;
}

/** Pure parser extracting indie brands from PLMA/ISSA/NY NOW exhibitor pages or Amazon New Releases / Movers hits. */
export function parseTradeShowOrNewReleaseHit(hit: { title: string; url: string; content: string }): TradeShowOrNewReleaseParsed | null {
  const url = hit.url.trim();
  const title = hit.title.trim();
  const combined = `${title} ${hit.content}`;

  // Track A: Amazon New Releases / Movers & Shakers / Product surge
  const asinMatch = url.match(/amazon\.com\/(?:[^/]+\/)?(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
  if (asinMatch) {
    const validated = validateAmazonProductCandidate({ asin: asinMatch[1], title });
    if (!validated) return null;
    const rawBrand = validated.title.split(/\s+(?:Laundry|Dishwasher|Detergent|Scent|Plant|Eco|All|Natural|Liquid|Free|Unscented|\d)/i)[0]?.trim() || '';
    const brandName = rawBrand.split(/\s+/).slice(0, 3).join(' ').replace(/[,:\-|&]+$/, '').trim();
    if (
      !brandName ||
      brandName.length < 3 ||
      /^\d/.test(brandName) ||
      /^(glass|plastic|bamboo|stainless|acrylic|pack|set|buy|best|top|new|amazon)$/i.test(brandName) ||
      detectGiantParent(brandName).isGiant ||
      detectSelfManufacturer(brandName).isSelfMfg
    ) {
      return null;
    }
    return {
      brandName,
      signalType: 'AMAZON_NEW_RELEASE_SURGE',
      channelLabel: 'Amazon US New Releases / Movers',
      sourceUrl: `https://www.amazon.com/dp/${validated.asin}`,
      snippet: validated.title.slice(0, 220),
      asin: validated.asin,
    };
  }

  // Track B: PLMA / ISSA / NY NOW / Cosmoprof exhibitor & indie brand showcase
  const showMatch = combined.match(/\b(PLMA|ISSA\s*Show|NY\s*NOW|Cosmoprof\s*North\s*America|Expo\s*West|Natural\s*Products\s*Expo)\b/i);
  if (showMatch && /\b(laundry|detergent|dishwasher|scent|home\s*fragrance|home\s*care|cleaning|private\s*label)\b/i.test(combined)) {
    const candidate = title
      .replace(/\s*[-|–—]\s*(?:PLMA|ISSA|NY NOW|Cosmoprof|Expo West|Exhibitor|Directory|MapYourShow|Swapcard).*$/i, '')
      .replace(/^Exhibitor:\s*/i, '')
      .split(/\s*[:|–—]\s*/)[0]
      ?.trim() || '';
    if (
      !candidate ||
      candidate.length < 3 ||
      candidate.length > 48 ||
      /^(exhibitor|directory|list|floor\s*plan|plma|issa|ny\s*now|cosmoprof|expo\s*west|202\d|trade\s*shows?|see\s+the\s+world|u\.?s\.?\s+private\s+label|private\s+label\s+manufacturers|home\s*&\s*health)/i.test(candidate) ||
      /\b(trade\s*shows?|manufacturers?\s+association|private\s+label\s+show|winners?|awards?|conference|summit|pavilion|registration|agenda|attend|sponsor|chicago|las\s+vegas|orlando)\b/i.test(candidate)
    ) {
      return null;
    }
    if (
      detectGiantParent(candidate).isGiant ||
      detectSelfManufacturer(candidate).isSelfMfg ||
      detectIndustrialCleaningEntity(candidate, combined).isIndustrial
    ) {
      return null;
    }
    return {
      brandName: candidate,
      signalType: 'TRADE_SHOW_BUYER',
      channelLabel: showMatch[1],
      sourceUrl: url,
      snippet: `${title} — ${hit.content}`.slice(0, 260),
    };
  }

  return null;
}

export async function runTradeShowAndNewReleasesSync(
  pool: pg.Pool,
  workspaceId: string,
  maxLeads = 16,
) {
  const errors: string[] = [];
  const candidates: TradeShowOrNewReleaseParsed[] = [];
  let excludedGiants = 0;

  // 1. If AIsa API is configured, pull Amazon US newest / trending listings directly
  const aisaCreds = await getAisaAmazonCredentials(pool, workspaceId);
  if (aisaCreds && (await reserveBudget(pool, workspaceId, 'TRADE_SHOW_NEW_RELEASES', 0.04))) {
    try {
      const res = await callAisaDataForSeo<{
        items?: Array<{ asin?: string; title?: string; brand?: string; url?: string; price_from?: number }>;
      }>(aisaCreds, 'merchant/amazon/products/live/advanced', [
        {
          keyword: 'laundry detergent pods',
          location_code: 2840,
          language_code: 'en_US',
          sort_by: 'newest',
          depth: 20,
        },
      ]);
      await reconcileReservedBudget(pool, workspaceId, 'TRADE_SHOW_NEW_RELEASES', 0.04, res.cost || 0.03);
      for (const item of res.data.items || []) {
        if (!item.asin || !item.title) continue;
        const validated = validateAmazonProductCandidate({ asin: item.asin, title: item.title });
        if (!validated) continue;
        const bName = (item.brand || validated.title.split(/\s+/)[0] || '').trim();
        if (!bName || bName.length < 3 || /^\d/.test(bName) || isGarbageOrGenericBrandName(bName).isGarbage) continue;
        if (
          detectGiantParent(bName).isGiant ||
          detectSelfManufacturer(bName).isSelfMfg ||
          detectIndustrialCleaningEntity(bName, validated.title).isIndustrial
        ) {
          excludedGiants++;
          continue;
        }
        candidates.push({
          brandName: bName,
          signalType: 'AMAZON_NEW_RELEASE_SURGE',
          channelLabel: 'Amazon US New Releases (AIsa API)',
          sourceUrl: item.url || `https://www.amazon.com/dp/${validated.asin}`,
          snippet: validated.title,
          asin: validated.asin,
        });
      }
    } catch (e) {
      await reconcileReservedBudget(pool, workspaceId, 'TRADE_SHOW_NEW_RELEASES', 0.04, 0);
      errors.push(`AIsa New Releases: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // 2. Public Trade Show Exhibitor Directories (PLMA / ISSA / NY NOW / Expo West) & Amazon New Releases SERP
  const queries = [
    '("PLMA" OR "Expo West") ("laundry" OR "dishwasher" OR "detergent") ("exhibitor" OR "private label" OR "brand") -P&G -Henkel -Clorox',
    '("NY NOW" OR "Cosmoprof North America") ("home fragrance" OR "laundry" OR "linen spray" OR "room spray") "exhibitor"',
    'site:amazon.com/dp ("New Release" OR "#1 New Release") ("laundry pods" OR "laundry sheets" OR "dishwasher pods" OR "scent booster") -tide -gain -downy',
  ];

  for (const q of queries) {
    try {
      const hits = await searchSearxng(q, 8);
      for (const h of hits) {
        const parsed = parseTradeShowOrNewReleaseHit(h);
        if (parsed) candidates.push(parsed);
      }
    } catch (e) {
      errors.push(`TradeShow/NewRelease query: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const seen = new Set<string>();
  const uniqueCands: Array<TradeShowOrNewReleaseParsed & { key: string }> = [];
  for (const cand of candidates) {
    if (isGarbageOrGenericBrandName(cand.brandName).isGarbage) continue;
    const key = normalizeCompanyName(cand.brandName);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    uniqueCands.push({ ...cand, key });
  }

  const preFiltered = excludedGiants;
  const batch = await scanCandidates(pool, workspaceId, 'TRADE_SHOW_NEW_RELEASES',
    uniqueCands, maxLeads, errors,
    cand => ({ key: `${cand.key}:${cand.asin || cand.sourceUrl}`, name: cand.brandName }),
    async (cand) => {
      const key = cand.key;
      const resolved = await resolveEntityWebsiteAndLinkedin(cand.brandName, 'laundry home care fragrance');
      let brandId = '';
      let created = false;
      if (resolved.domain) {
        const probed = await probeStorefrontDomain(pool, workspaceId, resolved.domain, {
          discoverySource: 'TRADE_SHOW_NEW_RELEASES',
          hintBrandName: cand.brandName,
        });
        if (probed?.excludedGiant) {
          excludedGiants++;
          return;
        }
        if (probed) {
          if (probed.icpSegment === 'REJECTED') return;
          brandId = probed.brandId;
          created = probed.created;
        }
      }

      const cats = detectCategoriesFromText(cand.snippet);
      if (!brandId) {
        const up = await upsertBrandEntity(pool, workspaceId, {
          canonicalName: cand.brandName,
          domain: resolved.domain,
          website: resolved.website,
          linkedinUrl: resolved.linkedinUrl,
          amazonStoreUrl: cand.asin ? cand.sourceUrl : '',
          icpSegment: cand.signalType === 'AMAZON_NEW_RELEASE_SURGE' || cats.length ? 'A1_NATIVE' : 'A2_ADJACENT',
          categories: cats.length ? cats : ['LAUNDRY_PODS', 'SCENT_BOOSTERS'],
          discoverySource: 'TRADE_SHOW_NEW_RELEASES',
          metadata: { trade_show_or_channel: cand.channelLabel },
        });
        if (['EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'REJECTED'].includes(up.icpSegment)) {
          excludedGiants++;
          return;
        }
        brandId = up.id;
        created = up.created;
      }

      if (cand.asin) {
        const validatedSku = validateAmazonProductCandidate({ asin: cand.asin, title: cand.snippet });
        if (validatedSku) {
          await upsertSku(pool, workspaceId, brandId, {
            channel: 'AMAZON',
            externalSkuId: validatedSku.asin,
            category: validatedSku.category,
            title: validatedSku.title,
            productUrl: cand.sourceUrl,
          });
        }
      }

      await upsertSignal(pool, workspaceId, brandId, {
        signalType: cand.signalType,
        trustTier: 'STRUCTURED_FACT',
        severityScore: cand.signalType === 'AMAZON_NEW_RELEASE_SURGE' ? 22 : 20,
        sampleSize: 1,
        headline:
          cand.signalType === 'AMAZON_NEW_RELEASE_SURGE'
            ? `Amazon US 新品榜起量单品：${cand.snippet.slice(0, 80)}（放量初期极易缺二供）`
            : `${cand.channelLabel} 参展/买方品牌：${cand.brandName}（明确拓展零售与自有品牌线）`,
        summary: cand.snippet,
        verbatimQuotes: [{ quote: `[${cand.channelLabel}] ${cand.snippet}`, url: cand.sourceUrl }],
        sourceConnectorType: 'TRADE_SHOW_NEW_RELEASES',
        sourceUrl: cand.sourceUrl,
        dedupKey: `tsnr:${cand.signalType.toLowerCase()}:${key}`,
      });

      return { id: brandId, created };
    });

  batch.filtered += preFiltered;
  return { ...batch, discovered: candidates.length, qualified: batch.brandIds.length, excludedGiants, errors };
}

// ============================================================================
// 4. CPSC OFFICIAL RECALL & NORTH AMERICA COMPLIANCE ALERT MONITOR
// ============================================================================

export interface CpscRecallRaw {
  RecallID?: number;
  RecallNumber?: string;
  RecallDate?: string;
  Title?: string;
  Description?: string;
  URL?: string;
  Products?: Array<{ Name?: string; Description?: string; NumberOfUnits?: string }>;
  Manufacturers?: Array<{ Name?: string }>;
  Distributors?: Array<{ Name?: string }>;
  Importers?: Array<{ Name?: string }>;
  Hazards?: Array<{ Name?: string }>;
}

export interface ParsedCpscRecallLead {
  brandName: string;
  recallNumber: string;
  recallDate: string;
  title: string;
  hazardSummary: string;
  unitsAffected: string;
  sourceUrl: string;
}

/** Pure parser for official CPSC SaferProducts REST JSON filtering household laundry/dishwasher packaging & chemical compliance recalls. */
export function parseCpscRecallRecords(records: CpscRecallRaw[]): ParsedCpscRecallLead[] {
  const out: ParsedCpscRecallLead[] = [];
  const seen = new Set<string>();

  for (const r of records || []) {
    const title = String(r.Title || '').trim();
    const desc = String(r.Description || '').trim();
    const prodNames = (r.Products || []).map((p) => `${p.Name || ''} ${p.Description || ''}`).join(' ');
    const hazards = (r.Hazards || []).map((h) => h.Name || '').join('; ');
    const combined = `${title} ${desc} ${prodNames} ${hazards}`;

    // Strictly match consumer laundry/dishwasher/household cleaning consumables (exclude appliances/toys/furniture)
    if (!/\b(laundry|detergent|dishwasher|fabric\s*softener|stain\s*remover|scent\s*boost|cleaning\s*(?:pods?|pacs?|sheets?|tablets?|liquid|solution))\b/i.test(combined)) {
      continue;
    }
    if (/\b(washing\s+machine|dryer\s+machine|dishwasher\s+appliance|portable\s+dishwasher|appliance|motor|electrical\s+fire)\b/i.test(combined)) {
      continue;
    }

    const rawOwner =
      r.Importers?.[0]?.Name ||
      r.Distributors?.[0]?.Name ||
      r.Manufacturers?.[0]?.Name ||
      title.match(/^([A-Z][A-Za-z0-9\s&'.-]{2,45}?)\s+Recalls\b/i)?.[1] ||
      '';
    const brandName = rawOwner.replace(/,?\s*(?:of\s+[A-Z][a-z]+.*)?$/, '').trim();
    if (!brandName || brandName.length < 3) continue;
    if (
      detectGiantParent(brandName).isGiant ||
      detectSelfManufacturer(brandName).isSelfMfg ||
      detectIndustrialCleaningEntity(brandName, combined).isIndustrial
    ) {
      continue;
    }

    const key = `${brandName.toLowerCase()}::${r.RecallNumber || r.RecallID || title.slice(0, 30)}`;
    if (seen.has(key)) continue;
    seen.add(key);

    out.push({
      brandName,
      recallNumber: String(r.RecallNumber || r.RecallID || ''),
      recallDate: String(r.RecallDate || '').slice(0, 10),
      title: title.slice(0, 220),
      hazardSummary: (hazards || desc).slice(0, 280),
      unitsAffected: String(r.Products?.[0]?.NumberOfUnits || '').trim(),
      sourceUrl: String(r.URL || 'https://www.cpsc.gov/Recalls'),
    });
  }

  return out;
}

export async function runCpscRecallMonitorSync(
  pool: pg.Pool,
  workspaceId: string,
  maxLeads = 14,
) {
  const errors: string[] = [];
  const parsedLeads: ParsedCpscRecallLead[] = [];
  let excludedGiants = 0;

  const twoYearsAgo = new Date(Date.now() - 2 * 365 * 86_400_000).toISOString().slice(0, 10);

  // 1 & 2. Run Official US CPSC REST API calls + Compliance RSS concurrently
  await Promise.all([
    ...['laundry', 'detergent', 'dishwasher'].map(async (term) => {
      try {
        const url = `https://www.saferproducts.gov/RestWebServices/Recall?format=json&ProductName=${encodeURIComponent(term)}&RecallDateStart=${twoYearsAgo}`;
        const res = await safePublicFetch(url, { timeoutMs: 12_000, maxBytes: 4 * 1024 * 1024, accept: 'application/json' });
        if (res.status === 200 && res.body.trim().startsWith('[')) {
          const raw = JSON.parse(res.body) as CpscRecallRaw[];
          parsedLeads.push(...parseCpscRecallRecords(raw));
        }
      } catch (e) {
        errors.push(`CPSC API (${term}): ${e instanceof Error ? e.message : String(e)}`);
      }
    }),
    (async () => {
      try {
        const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent('("1,4-dioxane" OR "child-resistant packaging" OR "CPSC recall") ("laundry detergent" OR "detergent pods" OR "laundry")')}&hl=en-US&gl=US&ceid=US:en`;
        const rssRes = await safePublicFetch(rssUrl, { timeoutMs: 10_000, accept: 'application/rss+xml,application/xml,text/xml' });
        if (rssRes.status === 200) {
          const items = parseGoogleNewsRssItems(rssRes.body);
          for (const item of items.slice(0, 8)) {
            const m = item.title.match(/^([A-Z][A-Za-z0-9\s&'.-]{2,38}?)\s+(?:Recalls|Issues\s+Recall|Pulls|Reformulates)\b/i);
            if (!m) continue;
            const bName = m[1].trim();
            if (isGarbageOrGenericBrandName(bName).isGarbage) continue;
            if (
              detectGiantParent(bName).isGiant ||
              detectSelfManufacturer(bName).isSelfMfg ||
              detectIndustrialCleaningEntity(bName, item.title).isIndustrial
            ) {
              excludedGiants++;
              continue;
            }
            const parsedDateMs = item.pubDate ? Date.parse(item.pubDate) : NaN;
            const safeRecallDate = Number.isFinite(parsedDateMs) ? new Date(parsedDateMs).toISOString().slice(0, 10) : '';
            parsedLeads.push({
              brandName: bName,
              recallNumber: 'COMPLIANCE_NEWS',
              recallDate: safeRecallDate,
              title: item.title.slice(0, 220),
              hazardSummary: `${item.source ? `[${item.source}] ` : ''}${item.title}`,
              unitsAffected: '',
              sourceUrl: item.link,
            });
          }
        }
      } catch (e) {
        errors.push(`Compliance RSS: ${e instanceof Error ? e.message : String(e)}`);
      }
    })(),
  ]);

  const seenBrands = new Set<string>();
  const uniqueLeads: Array<ParsedCpscRecallLead & { key: string }> = [];
  for (const lead of parsedLeads) {
    if (isGarbageOrGenericBrandName(lead.brandName).isGarbage) continue;
    const key = normalizeCompanyName(lead.brandName);
    if (!key || seenBrands.has(key)) continue;
    seenBrands.add(key);
    uniqueLeads.push({ ...lead, key });
  }

  const batch = await scanCandidates(pool, workspaceId, 'CPSC_RECALL_MONITOR',
    uniqueLeads, maxLeads, errors,
    lead => ({ key: `${lead.key}:${lead.recallNumber || lead.sourceUrl}`, name: lead.brandName }),
    async (lead) => {
      const key = lead.key;
      const resolved = await resolveEntityWebsiteAndLinkedin(lead.brandName, 'laundry detergent cleaning');
      let brandId = '';
      let created = false;
      if (resolved.domain) {
        const probed = await probeStorefrontDomain(pool, workspaceId, resolved.domain, {
          discoverySource: 'CPSC_RECALL_MONITOR',
          hintBrandName: lead.brandName,
        });
        if (probed?.excludedGiant) {
          excludedGiants++;
          return;
        }
        if (probed) {
          if (probed.icpSegment === 'REJECTED') return;
          brandId = probed.brandId;
          created = probed.created;
        }
      }

      const cats = detectCategoriesFromText(`${lead.title} ${lead.hazardSummary}`);
      if (!brandId) {
        const up = await upsertBrandEntity(pool, workspaceId, {
          canonicalName: lead.brandName,
          domain: resolved.domain,
          website: resolved.website,
          linkedinUrl: resolved.linkedinUrl,
          hqCountry: 'US',
          icpSegment: 'A1_NATIVE',
          categories: cats.length ? cats : ['LAUNDRY_PODS'],
          discoverySource: 'CPSC_RECALL_MONITOR',
        });
        if (['EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'REJECTED'].includes(up.icpSegment)) {
          excludedGiants++;
          return;
        }
        brandId = up.id;
        created = up.created;
      }

      await upsertSignal(pool, workspaceId, brandId, {
        signalType: 'COMPLIANCE_RECALL_WINDOW',
        trustTier: 'STRUCTURED_FACT',
        severityScore: 24,
        sampleSize: 1,
        headline: `CPSC / 北美合规预警：${lead.title.slice(0, 90)}${lead.unitsAffected ? ` (${lead.unitsAffected})` : ''}`,
        summary: `召回/合规编号 ${lead.recallNumber} (${lead.recallDate || '近期'})：${lead.hazardSummary}。高度匹配 LANCCO 16 CFR 1700 童锁防潮包材与合规配方替换方案。`,
        verbatimQuotes: [
          {
            quote: `[CPSC #${lead.recallNumber}] ${lead.title} | Hazard: ${lead.hazardSummary.slice(0, 180)}`,
            url: lead.sourceUrl,
          },
        ],
        sourceConnectorType: 'CPSC_RECALL_MONITOR',
        sourceUrl: lead.sourceUrl,
        dedupKey: `cpsc:${lead.recallNumber}:${key}`,
      });

      return { id: brandId, created };
    });

  return { ...batch, discovered: parsedLeads.length, qualified: batch.brandIds.length, excludedGiants, errors };
}
