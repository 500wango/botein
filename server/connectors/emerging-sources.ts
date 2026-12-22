import type pg from 'pg';
import { mapWithConcurrency } from '../lib/concurrency.ts';
import {
  detectCategoriesFromText,
  detectGiantParent,
  detectIndustrialCleaningEntity,
  detectSelfManufacturer,
  isGarbageOrGenericBrandName,
  isNonBrandDirectoryHost,
  normalizeCompanyName,
  normalizeDomain,
  upsertBrandEntity,
  upsertSignal,
} from '../lib/entity-gate.ts';
import { resolveEntityWebsiteAndLinkedin, verifyCandidateWebsite } from '../lib/entity-resolver.ts';
import { safePublicFetch, searchSearxng } from '../lib/ssrf.ts';
import { probeStorefrontDomain } from './shopify-probe.ts';

export interface DiscoveredEmergingCandidate {
  brandName: string;
  directDomain?: string;
  signalType: 'EWG_VERIFIED_CLEAN' | 'FAIRE_WHOLESALE_BRAND' | 'CROWDFUNDING_LAUNCH' | 'FUNDING_EXPANSION';
  discoverySource: 'EWG_CLEANING_VERIFIED' | 'FAIRE_CROWDFUND_RADAR' | 'CLEANING_NEWS_FUNDING_RSS';
  headline: string;
  summary: string;
  quote: string;
  sourceUrl: string;
  severityScore: number;
  icpSegmentHint?: 'A1_NATIVE' | 'A2_ADJACENT';
}

export interface RssNewsItem {
  title: string;
  link: string;
  pubDate: string;
  source: string;
}

const SKIP_EDITORIAL_HOSTS = new Set([
  'nontoxicfinder.com',
  'ewg.org',
  'wirecutter.com',
  'nytimes.com',
  'goodhousekeeping.com',
  'cnn.com',
  'forbes.com',
  'healthline.com',
  'consumerreports.org',
  'thegoodtrade.com',
]);

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function titleCaseIfAllCaps(name: string): string {
  const letters = name.replace(/[^A-Za-z]/g, '');
  if (letters.length >= 4 && name === name.toUpperCase()) {
    return name
      .toLowerCase()
      .split(/\s+/)
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
  }
  return name;
}

/** Pure parser extracting EWG-verified or rated clean consumer brands from SerpApi/SearXNG hits. */
export function parseEwgBrandFromHit(hit: { title: string; url: string; content: string }): {
  brandName: string;
  directDomain?: string;
} | null {
  const url = hit.url.trim();
  const title = hit.title.trim();

  if (/ewg\.org\/cleaners\/(?:brand|business)\/\d+-([^/]+)/i.test(url)) {
    const ratingBrand = title
      .replace(/^EWG's Guide to Healthy Cleaning\s*\|\s*/i, '')
      .replace(/\s+Cleaner Ratings.*$/i, '')
      .trim();
    const slugBrand = (url.match(/\/\d+-([^/]+)/)?.[1] || '')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/LLC|Inc/gi, '')
      .trim();
    const brandName = ratingBrand && ratingBrand.length >= 3 ? ratingBrand : slugBrand;
    if (!brandName || /^(all|target brands|walmart|amazon|generic)$/i.test(brandName)) return null;
    return { brandName };
  }

  // Brand storefront announcing its own EWG Verified detergent/pods/sheets SKU
  try {
    const parsed = new URL(url);
    const dom = normalizeDomain(parsed.hostname);
    if (!dom || isNonBrandDirectoryHost(dom) || SKIP_EDITORIAL_HOSTS.has(dom)) return null;
    const text = `${title} ${hit.content}`;
    if (!/ewg\s*verified/i.test(text) || !/\b(laundry|dishwasher|detergent|pods?|sheets?|cleaner)\b/i.test(text)) {
      return null;
    }
    const rawPrefix = title.split(/\s*[|–—]\s*/)[0]?.trim() || '';
    const brandCandidate =
      !/^(ewg\s*verified|best|top|least|\d+)/i.test(rawPrefix) && rawPrefix.length >= 3 && rawPrefix.length <= 36
        ? rawPrefix.replace(/\s+ewg.*$/i, '').trim()
        : '';
    const stem = dom.split('.')[0].replace(/-/g, ' ');
    const fallbackName = stem.charAt(0).toUpperCase() + stem.slice(1);
    const brandName = brandCandidate.length >= 3 && !/laundry detergent/i.test(brandCandidate) ? brandCandidate : fallbackName;
    if (!brandName || brandName.length < 3) return null;
    return { brandName, directDomain: dom };
  } catch {
    return null;
  }
}

/** Pure parser extracting B2B wholesale brands on Faire & consumable cleaning launches on Kickstarter. */
export function parseFaireOrKickstarterHit(hit: { title: string; url: string; content: string }): {
  brandName: string;
  platform: 'FAIRE' | 'KICKSTARTER';
  canonicalUrl: string;
} | null {
  const url = hit.url.trim();
  const title = hit.title.trim();

  const faireMatch = url.match(/^(https:\/\/www\.faire\.com\/brand\/b_[a-z0-9]+)/i);
  if (faireMatch) {
    const cleanName = title
      .replace(/\s+wholesale\s+products.*$/i, '')
      .replace(/\s+wholesale.*$/i, '')
      .replace(/\s*\|\s*Faire.*$/i, '')
      .trim();
    if (
      !cleanName ||
      cleanName.length < 3 ||
      /^(laundry sheets?|laundry pods?|detergent sheets?|scent boosters?|dishwasher pods?|dishwasher tablets?|household supplies?)$/i.test(
        cleanName,
      )
    ) {
      return null;
    }
    return {
      brandName: cleanName.slice(0, 70),
      platform: 'FAIRE',
      canonicalUrl: faireMatch[1],
    };
  }

  const ksMatch = url.match(/^(https:\/\/www\.kickstarter\.com\/projects\/[^/]+\/[^/?#]+)/i);
  if (ksMatch && !/\/(?:comments|faqs|rewards|community|pledge)\b/i.test(url)) {
    const combined = `${title} ${hit.content}`;
    if (/\b(portable\s+dishwasher|dishwasher\s+machine|washing\s+machine|cocktail|speaker|hardware|robot)\b/i.test(combined)) {
      return null;
    }
    if (!/\b(laundry\s*(?:sheets?|pods?|strips?|detergent)|detergent\s*sheets?|dishwasher\s*(?:pods?|tablets?|tabs?)|scent\s*boost(?:er|ers)?)\b/i.test(combined)) {
      return null;
    }
    const stripped = title
      .replace(/\s*[—–\-|]\s*(?:Kickstarter|Updates|Description).*$/i, '')
      .replace(/\s+by\s+[A-Z][A-Za-z0-9\s.'-]+$/i, '')
      .trim();
    const projectBrand = stripped.split(/\s*[|:]\s*/)[0]?.trim() || '';
    if (!projectBrand || projectBrand.length < 3) return null;
    return {
      brandName: projectBrand.slice(0, 70),
      platform: 'KICKSTARTER',
      canonicalUrl: ksMatch[1],
    };
  }

  return null;
}

/** Pure XML parser for Google News RSS items. */
export function parseGoogleNewsRssItems(xml: string): RssNewsItem[] {
  const items: RssNewsItem[] = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)) {
    const block = m[1];
    const titleRaw = block.match(/<title>([\s\S]*?)<\/title>/i)?.[1] || '';
    const linkRaw = block.match(/<link>([\s\S]*?)<\/link>/i)?.[1] || '';
    const dateRaw = block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i)?.[1] || '';
    const srcRaw = block.match(/<source[^>]*>([\s\S]*?)<\/source>/i)?.[1] || '';
    const title = decodeXmlEntities(titleRaw);
    const link = decodeXmlEntities(linkRaw);
    if (!title || !link.startsWith('http')) continue;
    items.push({
      title,
      link,
      pubDate: decodeXmlEntities(dateRaw),
      source: decodeXmlEntities(srcRaw),
    });
  }
  return items;
}

/** Pure extractor pulling non-giant funding/launch CPG brands from News RSS headlines (blocking elder/home-health & fashion/airline noise). */
export function extractBrandFromNewsHeadline(rawTitle: string): { brandName: string; cleanHeadline: string } | null {
  const cleanHeadline = rawTitle.replace(/\s+-\s+[^-]+$/, '').trim();
  if (
    /\b(medicaid|home\s*health|senior\s*care|caregiver|nursing|disability|hospital|clinic|patient|john\s+mayer|guitar|whirlpool|alliance\s+laundry|air\s*france|airline|victoria'?s\s*secret|guerlain|henri\s*bendel|bluemercury|sephora|chanel|dior|courteney\s*cox|tyrese)\b/i.test(
      cleanHeadline,
    )
  ) {
    return null;
  }
  if (
    !/\b(laundry\s*(?:pods?|sheets?|detergent|strips?|care)|dishwasher\s*(?:pods?|tablets?|detergent)|scent\s*booster|refillable\s*cleaning|cleaning\s*brand)\b/i.test(
      cleanHeadline,
    )
  ) {
    return null;
  }

  const m = cleanHeadline.match(
    /^([A-Z0-9][A-Za-z0-9'’&.\- ]{1,38}?)\s+(?:launches|raises|secures|closes|expands|unveils|introduces|announces|debuts|rolls\s+out)\b/i,
  );
  if (!m) return null;
  const candidate = titleCaseIfAllCaps(m[1].trim());
  if (
    candidate.length < 3 ||
    candidate.split(/\s+/).length > 4 ||
    /^(a |an |the |new |dutch |uk |us |local |this |why |how |opinion|startup|company|report)/i.test(candidate)
  ) {
    return null;
  }
  if (detectGiantParent(candidate).isGiant || detectSelfManufacturer(candidate).isSelfMfg) {
    return null;
  }
  return { brandName: candidate, cleanHeadline };
}

/** Shared ingestion pipeline across EWG, Faire/Kickstarter, and Cleaning News RSS (no duplicated DB/resolve/probe logic). */
async function ingestEmergingCandidates(
  pool: pg.Pool,
  workspaceId: string,
  candidates: DiscoveredEmergingCandidate[],
  maxLeads: number,
): Promise<{ discovered: number; qualified: number; excludedGiants: number; brandIds: string[]; errors: string[] }> {
  const seenNames = new Set<string>();
  const seenDomains = new Set<string>();
  const brandIds: string[] = [];
  const errors: string[] = [];
  let qualified = 0;
  let excludedGiants = 0;

  const filteredCandidates: DiscoveredEmergingCandidate[] = [];
  for (const cand of candidates) {
    if (isGarbageOrGenericBrandName(cand.brandName).isGarbage) continue;
    const normKey = normalizeCompanyName(cand.brandName);
    if (!normKey || seenNames.has(normKey)) continue;
    seenNames.add(normKey);

    const giant = detectGiantParent(cand.brandName, cand.directDomain);
    const industrial = detectIndustrialCleaningEntity(cand.brandName, `${cand.headline} ${cand.summary}`);
    const selfMfg = detectSelfManufacturer(cand.brandName, cand.directDomain, cand.summary);
    if (giant.isGiant || industrial.isIndustrial || selfMfg.isSelfMfg) {
      excludedGiants++;
      continue;
    }
    filteredCandidates.push(cand);
  }

  await mapWithConcurrency(filteredCandidates.slice(0, maxLeads * 2), 4, async (cand) => {
    if (brandIds.length >= maxLeads) return;
    const normKey = normalizeCompanyName(cand.brandName);
    try {
      let resolved: { domain: string; website: string; linkedinUrl: string; websiteVerified?: boolean };
      if (cand.directDomain) {
        const verdict = await verifyCandidateWebsite(cand.directDomain, cand.brandName);
        resolved = verdict.verified
          ? { domain: verdict.finalDomain, website: verdict.finalUrl, linkedinUrl: '', websiteVerified: true }
          : { domain: '', website: '', linkedinUrl: '', websiteVerified: false };
      } else {
        // Avoid firing paid LinkedIn SERP calls during unverified discovery; LinkedIn is resolved later in People Waterfall
        resolved = await resolveEntityWebsiteAndLinkedin(cand.brandName, 'laundry cleaning');
      }

      if (brandIds.length >= maxLeads) return;

      let domain = resolved.websiteVerified ? resolved.domain : '';
      if (domain) {
        if (seenDomains.has(domain)) return;
        seenDomains.add(domain);
        if (
          detectGiantParent(cand.brandName, domain).isGiant ||
          detectSelfManufacturer(cand.brandName, domain).isSelfMfg
        ) {
          excludedGiants++;
          return;
        }
      }

      let brandId = '';
      if (domain) {
        const probed = await probeStorefrontDomain(pool, workspaceId, domain, {
          discoverySource: cand.discoverySource,
          hintBrandName: cand.brandName,
        });
        if (probed) {
          if (probed.excludedGiant) {
            excludedGiants++;
            return;
          }
          brandId = probed.brandId;
        } else if (!cand.directDomain) {
          // Resolved domain had no matching cleaning/adjacent storefront SKUs (e.g. generic word proofed.com); keep brand unlinked rather than misbinding
          domain = '';
        }
      }

      if (!brandId) {
        const cats = detectCategoriesFromText(`${cand.headline} ${cand.summary}`);
        const upserted = await upsertBrandEntity(pool, workspaceId, {
          canonicalName: cand.brandName,
          domain,
          website: domain ? resolved.website : '',
          linkedinUrl: domain ? resolved.linkedinUrl : '',
          icpSegment: cand.icpSegmentHint || (cats.length > 0 ? 'A1_NATIVE' : 'A2_ADJACENT'),
          categories: cats.length ? cats : ['LAUNDRY_PODS', 'LAUNDRY_SHEETS'],
          discoverySource: cand.discoverySource,
        });
        if (['EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'REJECTED'].includes(upserted.icpSegment)) {
          excludedGiants++;
          return;
        }
        brandId = upserted.id;
      }

      await upsertSignal(pool, workspaceId, brandId, {
        signalType: cand.signalType,
        trustTier: 'AGGREGATED_SIGNAL',
        severityScore: cand.severityScore,
        sampleSize: 1,
        headline: cand.headline,
        summary: cand.summary,
        verbatimQuotes: [{ quote: cand.quote.slice(0, 260), url: cand.sourceUrl }],
        sourceConnectorType: cand.discoverySource,
        sourceUrl: cand.sourceUrl,
        dedupKey: `${cand.signalType.toLowerCase()}:${normKey}`,
      });

      if (brandIds.length < maxLeads) {
        brandIds.push(brandId);
        qualified++;
      }
    } catch (e) {
      errors.push(`${cand.brandName}: ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  return {
    discovered: candidates.length,
    qualified,
    excludedGiants,
    brandIds,
    errors,
  };
}

/** Source 1: EWG Verified & Healthy Cleaning Consumer Brands via AIsa Web Search / SearXNG (never bypasses WAF). */
export async function runEwgCleaningSync(
  pool: pg.Pool,
  workspaceId: string,
  maxLeads = 14,
): Promise<{ discovered: number; qualified: number; excludedGiants: number; brandIds: string[]; errors: string[] }> {
  const queries = [
    '"EWG VERIFIED" ("laundry detergent" OR "laundry pods" OR "laundry sheets" OR "dishwasher") -site:ewg.org -site:amazon.com -site:walmart.com -site:target.com',
    'site:ewg.org/cleaners "VERIFIED" ("Laundry" OR "Dish")',
    'site:ewg.org/cleaners/brand ("Laundry" OR "Dishwasher")',
  ];

  const candidates: DiscoveredEmergingCandidate[] = [];
  const errors: string[] = [];

  for (const q of queries) {
    try {
      const hits = await searchSearxng(q, 10);
      for (const hit of hits) {
        const parsed = parseEwgBrandFromHit(hit);
        if (!parsed) continue;
        candidates.push({
          brandName: parsed.brandName,
          directDomain: parsed.directDomain,
          signalType: 'EWG_VERIFIED_CLEAN',
          discoverySource: 'EWG_CLEANING_VERIFIED',
          headline: `EWG 环保清洁认证/收录品牌：${parsed.brandName}`,
          summary: hit.content || `EWG Healthy Cleaning 收录该消费级清洁品牌（${hit.title}），成分合规导向明显。`,
          quote: `${hit.title} | ${hit.content}`.trim(),
          sourceUrl: hit.url,
          severityScore: 17,
        });
      }
    } catch (e) {
      errors.push(`EWG query: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const res = await ingestEmergingCandidates(pool, workspaceId, candidates, maxLeads);
  return { ...res, errors: [...errors, ...res.errors] };
}

/** Source 2: Faire B2B Wholesale Brands & Kickstarter Consumable Cleaning Launches. */
export async function runFaireCrowdfundSync(
  pool: pg.Pool,
  workspaceId: string,
  maxLeads = 16,
): Promise<{ discovered: number; qualified: number; excludedGiants: number; brandIds: string[]; errors: string[] }> {
  const queries = [
    'site:faire.com/brand ("laundry pods" OR "laundry detergent")',
    'site:faire.com/brand ("laundry sheets" OR "detergent sheets")',
    'site:faire.com/brand ("dishwasher pods" OR "dishwasher tablets" OR "scent booster" OR "laundry beads")',
    'site:kickstarter.com/projects ("laundry sheets" OR "laundry pods" OR "detergent sheets" OR "dishwasher tablets") -portable',
  ];

  const candidates: DiscoveredEmergingCandidate[] = [];
  const errors: string[] = [];

  for (const q of queries) {
    try {
      const hits = await searchSearxng(q, 10);
      for (const hit of hits) {
        const parsed = parseFaireOrKickstarterHit(hit);
        if (!parsed) continue;
        const isKs = parsed.platform === 'KICKSTARTER';
        candidates.push({
          brandName: parsed.brandName,
          signalType: isKs ? 'CROWDFUNDING_LAUNCH' : 'FAIRE_WHOLESALE_BRAND',
          discoverySource: 'FAIRE_CROWDFUND_RADAR',
          headline: isKs
            ? `Kickstarter 消费级清洁众筹品牌：${parsed.brandName}（轻资产扩品期）`
            : `Faire B2B 批发在售日化品牌：${parsed.brandName}`,
          summary: hit.content || `${parsed.brandName} 在 ${parsed.platform} 公开招商/发新品，典型中小品牌无自建工厂特征。`,
          quote: `${hit.title} | ${hit.content}`.trim(),
          sourceUrl: parsed.canonicalUrl,
          severityScore: isKs ? 20 : 18,
          icpSegmentHint: 'A1_NATIVE',
        });
      }
    } catch (e) {
      errors.push(`Faire/Kickstarter query: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const res = await ingestEmergingCandidates(pool, workspaceId, candidates, maxLeads);
  return { ...res, errors: [...errors, ...res.errors] };
}

/** Source 5: Google News RSS Funding & SKU Expansion Radar for Household Cleaning & Fragrance Brands. */
export async function runCleaningNewsFundingSync(
  pool: pg.Pool,
  workspaceId: string,
  maxLeads = 12,
): Promise<{ discovered: number; qualified: number; excludedGiants: number; brandIds: string[]; errors: string[] }> {
  const feedQueries = [
    '("laundry pods" OR "laundry sheets" OR "laundry detergent" OR "dishwasher pods" OR "scent booster") ("raises" OR "funding" OR "seed round" OR "Series A" OR "expands")',
    '("cleaning brand" OR "refillable cleaning" OR "dishwasher tablets") ("raises" OR "Series A" OR "seed funding" OR "launches" "detergent" OR "laundry")',
  ];

  const candidates: DiscoveredEmergingCandidate[] = [];
  const errors: string[] = [];

  for (const fq of feedQueries) {
    try {
      const rssUrl = `https://news.google.com/rss/search?q=${encodeURIComponent(fq)}&hl=en-US&gl=US&ceid=US:en`;
      const res = await safePublicFetch(rssUrl, { timeoutMs: 10_000, accept: 'application/rss+xml,application/xml,text/xml' });
      if (res.status !== 200) continue;

      const items = parseGoogleNewsRssItems(res.body);
      for (const item of items) {
        const extracted = extractBrandFromNewsHeadline(item.title);
        if (!extracted) continue;
        const isFunding = /\b(raises|funding|seed|series\s*[ab]|secures|closes|million)\b/i.test(extracted.cleanHeadline);
        candidates.push({
          brandName: extracted.brandName,
          signalType: 'FUNDING_EXPANSION',
          discoverySource: 'CLEANING_NEWS_FUNDING_RSS',
          headline: isFunding
            ? `近期融资/扩产动态：${extracted.cleanHeadline.slice(0, 95)}`
            : `新品上线动态：${extracted.cleanHeadline.slice(0, 95)}`,
          summary: `${item.source ? `[${item.source}] ` : ''}${extracted.cleanHeadline}${item.pubDate ? ` (${item.pubDate.slice(0, 16)})` : ''}`,
          quote: extracted.cleanHeadline,
          sourceUrl: item.link,
          severityScore: isFunding ? 21 : 17,
        });
      }
    } catch (e) {
      errors.push(`News RSS (${fq.slice(0, 28)}): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const res = await ingestEmergingCandidates(pool, workspaceId, candidates, maxLeads);
  return { ...res, errors: [...errors, ...res.errors] };
}
