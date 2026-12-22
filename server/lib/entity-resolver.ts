import { detectBlockedOrThinHtml, isBrowserFetchEnabled, safeBrowserRender } from './browser-fetch.ts';
import { TtlLruCache } from './concurrency.ts';
import { getCountryMarket } from './country-markets.ts';
import {
  detectGiantOwnershipDisclosure,
  detectGiantParent,
  detectSelfManufacturer,
  inferCountryFromCcTld,
  isNonBrandDirectoryHost,
  normalizeCompanyName,
  normalizeDomain,
} from './entity-gate.ts';
import { extractHtmlMetadata, htmlToText, safePublicFetch, searchSearxng } from './ssrf.ts';

export interface ResolvedEntityLinks {
  website: string;
  domain: string;
  linkedinUrl: string;
  websiteVerified?: boolean;
}

export interface WebsiteVerificationVerdict {
  verified: boolean;
  disposition?: 'VERIFIED' | 'HARD_REJECT' | 'SOFT_UNREACHABLE';
  finalDomain: string;
  finalUrl: string;
  reason: string;
  html?: string;
  text?: string;
}

export interface BrandWebsiteAndFactoryAuditResult {
  domain: string;
  website: string;
  linkedinUrl: string;
  websiteVerified: boolean;
  websiteReason: string;
  websiteChanged: boolean;
  factoryStatus: 'CLEAR_NO_OWN_FACTORY' | 'SELF_MANUFACTURER' | 'EXCLUDED_GIANT';
  factoryAuditMethod: 'RULE_MATCH' | 'WEBSITE_HOMEPAGE' | 'WEBSITE_SUBPAGES' | 'SEARCH_CHECK';
  factoryEvidence: string;
  giantParent: string;
  checkedSubpages: string[];
}

const KNOWN_CORPORATE_DOMAINS: Record<string, string> = {
  'cot n wash': 'dropps.com',
  'blueland': 'blueland.com',
  'earth friendly': 'ecos.com',
  'jelmar': 'clrbrands.com',
  'sunshine makers': 'simplegreen.com',
  '1908': 'boulderclean.com',
  'purposebuilt': 'biokleenhome.com',
  'indigo wild': 'indigowild.com',
  'sutherland': 'charliesoap.com',
  'omi industries': 'freshwaveworks.com',
  'friendly organic': 'friendlyorganic.com',
  'heritage park laundry essentials': 'heritageparklaundry.com',
  'alen': 'alenusa.com',
  'sheets laundry club': 'sheetslaundryclub.com',
  'carrollclean': 'carrollclean.com',
  'wbm': 'wbminternational.com',
  'meliora': 'meliorameansbetter.com',
  'attitude living': 'attitudeliving.com',
  'tru earth': 'tru.earth',
  'kind laundry': 'kindlaundry.com',
  'grab green': 'grabgreenhome.com',
  'the unscented company': 'unscentedco.com',
  'unscented company': 'unscentedco.com',
  'nellie': 'nelliesclean.com',
  'pacha soap': 'pachasoap.com',
  'nature clean': 'natureclean.ca',
  'lavant': 'lavantcollective.com',
  'l avant': 'lavantcollective.com',
  'full circle': 'fullcirclehome.com',
  'rebel green': 'rebelgreen.com',
  'eco me': 'eco-me.com',
  'therapy clean': 'therapyclean.com',
};

const GENERIC_NON_UNIQUE_TERMS = new Set(['pods', 'sheets', 'laundry', 'soap', 'clean', 'fresh', 'pure', 'eco', 'home']);

const OFF_INDUSTRY_DOMAIN_OR_NAME_RE =
  /\b(investment|capital|ventures|holdings|charity|foundation|church|podcast|photography|photo|photographer|homeswap|home\s*swap|seo|saas|software|analytics|fintech|crypto|edtech|k12|realty|realestate|mortgage|insurance|lawfirm|attorney|dental|dentist|clinic|hospital|music|records|film|cinema|gaming|esports|travel|airlines|booking|agency|consulting|printing|print\s*shop|signage|graphic\s*design|gr[áa]fica|comunica[çc][ãa]o\s*visual|impress[ãa]o|web\s*design|hosting|casino|betting|auto\s*repair|dealership)\b/i;

const PARKED_OR_PLACEHOLDER_RE =
  /\b(domain\s+(?:is\s+)?(?:for\s+sale|parked|expired|available)|buy\s+this\s+domain|this\s+domain\s+may\s+be\s+for\s+sale|sedo\s+domain|hugedomains|afternic|godaddy|dan\.com|account\s+suspended|welcome\s+to\s+nginx|apache2\s+(?:ubuntu|debian)\s+default\s+page|index\s+of\s+\/)\b/i;

const CORE_CLEANING_INDUSTRY_RE =
  /\b(laundry|detergent|dishwasher|dish\s*soap|dishwash|fabric\s*softener|stain\s*remover|scent\s*boost(?:er|ers)?|dryer\s*sheet|home\s*care|homecare|household\s*(?:clean|essential|product|care)|cleaning\s*(?:product|supply|supplies|pod|tablet|sheet|solution|brand|spray|cloth)|all[- ]?purpose\s*cleaner|surface\s*cleaner|plant[- ]?based\s*clean|eco[- ]?friendly\s*clean|room\s*spray|linen\s*spray|home\s*fragrance|home\s*scent|scent\s*diffuser|reed\s*diffuser|diffuser|air\s*care|aromatherapy|hand\s*soap|castile\s*soap|soap\s*bar|body\s*wash|shampoo\s*bar|washing\s*powder|washing\s*liquid|laundry\s*pods?|laundry\s*sheets?|detergent\s*pods?|detergent\s*sheets?|dishwasher\s*tabs?|dishwasher\s*tablets?|tv[äa]tt(?:medel|kapslar)?|vask(?:emiddel|ekapsler)?|wasch(?:mittel|kapseln)?|geschirrsp[üu]l|reiniger|lessive|lave[- ]?vaisselle|nettoyant|detersivo|bucato|lavastoviglie|detergente|limpieza|lavavajillas|lavander[íi]a|wasmiddel|schoonmaak|wascapsules|pranie|kapsu[łl]ki|deterd[žz]ent|rublje|pranje|omek[šs]iva[čc]|perilo|pralni|deterjan|[çc]ama[şs][ıi]r|bula[şs][ıi]k|temizlik|sab[ãa]o|amaciante|mos[óo]kapszul|pesukapsel|skalbim|vi[eê]n\s*gi[aặ]t)\b|(?:стирк|моющее|капсул|洗濯|洗剤|柔軟剤|ジェルボール|세탁|세제|캡슐|ซักผ้า|น้ำยาซักผ้า|غسيل|منظف|洗衣|洗洁精|凝珠|留香珠)/i;

const DISTRIBUTOR_INDUSTRY_RE =
  /\b(janitorial|sanitation|hygiene|facility\s*suppl|cleaning\s*suppl|chemical\s*(?:supply|distributor|company)|wholesale|distributor|fmcg|consumer\s*goods|private\s*label|contract\s*manufactur|supermarket|grocery|importer)\b/i;

const EU_MARKET_SET = new Set([
  'UK', 'DE', 'FR', 'IT', 'ES', 'PT', 'NL', 'BE', 'AT', 'CH', 'IE', 'LU', 'MC', 'LI',
  'SE', 'NO', 'DK', 'FI', 'IS', 'EE', 'LV', 'LT', 'GR', 'CY', 'MT', 'SM', 'AD', 'VA',
  'PL', 'CZ', 'SK', 'HU', 'RO', 'BG', 'HR', 'SI', 'RS', 'BA', 'ME', 'MK', 'AL', 'UA', 'MD',
]);
const ANZ_MARKET_SET = new Set(['AU', 'NZ']);

const VERIFY_CACHE_TTL_MS = 15 * 60_000;
const verifyCache = new TtlLruCache<string, WebsiteVerificationVerdict>(300, VERIFY_CACHE_TTL_MS);

function lookupKnownCorporateDomain(normName: string): string {
  for (const [key, mapped] of Object.entries(KNOWN_CORPORATE_DOMAINS)) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const exactOrLeading =
      normName === key ||
      new RegExp(`^${escaped}(?:\\s|$)`, 'i').test(normName) ||
      (key.length >= 8 && new RegExp(`\\b${escaped}\\b`, 'i').test(normName));
    if (exactOrLeading) return mapped;
  }
  return '';
}

/**
 * Pure content-level verification gate deciding whether a fetched website genuinely belongs
 * to the target brand AND operates in the cleaning / home-care / fragrance (or B2B distributor) domain.
 */
export function evaluateWebsiteContentMatch(input: {
  brandName: string;
  candidateDomain: string;
  finalUrl: string;
  status: number;
  html: string;
  text: string;
  expectedCountryCode?: string;
  allowDistributorContext?: boolean;
}): WebsiteVerificationVerdict {
  const fallbackDom = normalizeDomain(input.candidateDomain);
  let finalDomain = fallbackDom;
  try {
    finalDomain = normalizeDomain(new URL(input.finalUrl).hostname) || fallbackDom;
  } catch {
    // keep candidate domain
  }

  if (!finalDomain) {
    return { verified: false, disposition: 'HARD_REJECT', finalDomain: '', finalUrl: '', reason: 'INVALID_DOMAIN' };
  }
  if (input.status === 0 || input.status === 403 || input.status === 429 || input.status >= 500) {
    return { verified: false, disposition: 'SOFT_UNREACHABLE', finalDomain, finalUrl: input.finalUrl, reason: `HTTP_${input.status}` };
  }
  if (input.status < 200 || input.status >= 400) {
    return { verified: false, disposition: 'HARD_REJECT', finalDomain, finalUrl: input.finalUrl, reason: `HTTP_${input.status}` };
  }
  if (isNonBrandDirectoryHost(finalDomain)) {
    return { verified: false, disposition: 'HARD_REJECT', finalDomain, finalUrl: input.finalUrl, reason: 'REDIRECTED_TO_DIRECTORY' };
  }

  const expectedCc = (input.expectedCountryCode || '').toUpperCase().trim();
  const finalCc = inferCountryFromCcTld(finalDomain);
  if (expectedCc && expectedCc !== 'US' && finalCc && finalCc !== expectedCc && !finalDomain.endsWith('.eu')) {
    const bothEu = EU_MARKET_SET.has(expectedCc) && EU_MARKET_SET.has(finalCc);
    const bothAnz = ANZ_MARKET_SET.has(expectedCc) && ANZ_MARKET_SET.has(finalCc);
    if (!bothEu && !bothAnz) {
      return { verified: false, disposition: 'HARD_REJECT', finalDomain, finalUrl: input.finalUrl, reason: `COUNTRY_MISMATCH:${finalCc}!=${expectedCc}` };
    }
  }

  const plainText = (input.text || htmlToText(input.html)).slice(0, 12_000);
  const blockedCheck = detectBlockedOrThinHtml(input.status, input.html, plainText);
  if (blockedCheck.reason === 'WAF_CHALLENGE') {
    return { verified: false, disposition: 'SOFT_UNREACHABLE', finalDomain, finalUrl: input.finalUrl, reason: 'WAF_CHALLENGE_UNVERIFIED' };
  }

  const meta = extractHtmlMetadata(input.html);
  const titleAndDesc = `${meta.title} ${meta.siteName} ${meta.description}`.trim();
  const fullHaystack = `${titleAndDesc} ${plainText}`;

  if (plainText.length < 40 && titleAndDesc.length < 10) {
    return { verified: false, disposition: 'SOFT_UNREACHABLE', finalDomain, finalUrl: input.finalUrl, reason: 'EMPTY_PAGE' };
  }
  if (PARKED_OR_PLACEHOLDER_RE.test(`${titleAndDesc} ${plainText.slice(0, 1500)}`)) {
    return { verified: false, disposition: 'HARD_REJECT', finalDomain, finalUrl: input.finalUrl, reason: 'PARKED_OR_PLACEHOLDER' };
  }

  const hasCoreIndustry = CORE_CLEANING_INDUSTRY_RE.test(fullHaystack);
  const hasDistIndustry = Boolean(input.allowDistributorContext && DISTRIBUTOR_INDUSTRY_RE.test(fullHaystack));
  const titleLooksOffIndustry = OFF_INDUSTRY_DOMAIN_OR_NAME_RE.test(`${titleAndDesc} ${finalDomain.replace(/[.-]/g, ' ')}`);

  if (!hasCoreIndustry && !hasDistIndustry) {
    const disp = plainText.length < 280 ? 'SOFT_UNREACHABLE' : 'HARD_REJECT';
    return { verified: false, disposition: disp, finalDomain, finalUrl: input.finalUrl, reason: 'NO_INDUSTRY_RELEVANCE' };
  }
  if (titleLooksOffIndustry && !CORE_CLEANING_INDUSTRY_RE.test(titleAndDesc) && !CORE_CLEANING_INDUSTRY_RE.test(plainText.slice(0, 3000))) {
    return { verified: false, disposition: 'HARD_REJECT', finalDomain, finalUrl: input.finalUrl, reason: 'OFF_INDUSTRY_TITLE' };
  }

  const cleanBrand = input.brandName.trim();
  const normBrand = normalizeCompanyName(cleanBrand);
  const compactBrand = normBrand.replace(/\s+/g, '');
  const brandTokens = normBrand.split(' ').filter((t) => t.length >= 3 && !GENERIC_NON_UNIQUE_TERMS.has(t));
  const allTokens = normBrand.split(' ').filter((t) => t.length >= 3);
  const matchTokens = brandTokens.length > 0 ? brandTokens : allTokens;

  const domainStem = finalDomain.split('.')[0].replace(/[^a-z0-9]/g, '');
  const domainStemIsGeneric = GENERIC_NON_UNIQUE_TERMS.has(domainStem);
  const headerLower = `${titleAndDesc} ${finalDomain}`.toLowerCase();
  const headerCompact = headerLower.replace(/[^a-z0-9]/g, '');
  const topBodyLower = plainText.slice(0, 2500).toLowerCase();

  let brandMatched = false;
  if (/[^\x00-\x7F]/.test(cleanBrand)) {
    const rawCore = cleanBrand.replace(/\s+/g, '').toLowerCase();
    brandMatched =
      headerLower.replace(/\s+/g, '').includes(rawCore) ||
      topBodyLower.replace(/\s+/g, '').includes(rawCore);
  }
  if (!brandMatched && compactBrand.length >= 4 && !GENERIC_NON_UNIQUE_TERMS.has(compactBrand)) {
    brandMatched =
      (!domainStemIsGeneric && domainStem.includes(compactBrand)) ||
      (!domainStemIsGeneric && domainStem.length >= 4 && compactBrand.includes(domainStem)) ||
      headerCompact.includes(compactBrand);
  }
  if (!brandMatched && matchTokens.length > 0) {
    const hasWord = (hay: string, tok: string) =>
      tok.length >= 4
        ? hay.includes(tok)
        : new RegExp(`(?:^|[^a-z0-9])${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^a-z0-9])`, 'i').test(hay);
    const headerHits = matchTokens.filter((t) => hasWord(headerLower, t)).length;
    const bodyHits = matchTokens.filter((t) => hasWord(topBodyLower, t)).length;
    brandMatched =
      headerHits >= Math.min(2, matchTokens.length) ||
      (matchTokens.length === 1 && headerHits === 1) ||
      (matchTokens.length >= 2 && bodyHits === matchTokens.length);
  }

  if (!brandMatched) {
    return { verified: false, disposition: 'HARD_REJECT', finalDomain, finalUrl: input.finalUrl, reason: 'BRAND_MISMATCH' };
  }

  return {
    verified: true,
    disposition: 'VERIFIED',
    finalDomain,
    finalUrl: `https://${finalDomain}`,
    reason: 'VERIFIED_LIVE',
  };
}

/**
 * Live official-website verifier (L1 HTTP fetch -> L2 CloakBrowser fallback when WAF/SPA).
 * Results are cached for 15 minutes per `(brand, domain, country)`.
 */
export async function verifyCandidateWebsite(
  candidateDomain: string,
  brandName: string,
  options: { expectedCountryCode?: string; allowDistributorContext?: boolean; bypassCache?: boolean } = {},
): Promise<WebsiteVerificationVerdict> {
  const cleanDom = normalizeDomain(candidateDomain);
  if (!cleanDom || isNonBrandDirectoryHost(cleanDom)) {
    return { verified: false, finalDomain: '', finalUrl: '', reason: 'INVALID_OR_DIRECTORY' };
  }

  const normBrand = normalizeCompanyName(brandName);
  const known = lookupKnownCorporateDomain(normBrand);
  if (known && cleanDom === known) {
    return { verified: true, finalDomain: cleanDom, finalUrl: `https://${cleanDom}`, reason: 'KNOWN_CORPORATE_DOMAIN' };
  }

  const cacheKey = `${normBrand}::${cleanDom}::${(options.expectedCountryCode || '').toUpperCase()}::${options.allowDistributorContext ? '1' : '0'}`;
  if (!options.bypassCache) {
    const cached = verifyCache.get(cacheKey);
    if (cached) return cached;
  }

  const url = `https://${cleanDom}`;
  let status = 0;
  let finalUrl = url;
  let html = '';
  let text = '';

  try {
    const res = await safePublicFetch(url, { timeoutMs: 7500, accept: 'text/html,application/xhtml+xml,*/*' });
    status = res.status;
    finalUrl = res.finalUrl || url;
    html = res.body;
    text = htmlToText(res.body);
  } catch {
    status = 0;
  }

  const l1Check = detectBlockedOrThinHtml(status, html, text);
  if (l1Check.shouldFallback && isBrowserFetchEnabled()) {
    const rendered = await safeBrowserRender(url, {
      waitUntil: 'domcontentloaded',
      timeoutMs: 16_000,
      settleMs: 1200,
    });
    if (rendered && rendered.html) {
      status = rendered.status;
      finalUrl = rendered.finalUrl || url;
      html = rendered.html;
      text = rendered.text || htmlToText(rendered.html);
    }
  }

  const verdict = evaluateWebsiteContentMatch({
    brandName,
    candidateDomain: cleanDom,
    finalUrl,
    status,
    html,
    text,
    expectedCountryCode: options.expectedCountryCode,
    allowDistributorContext: options.allowDistributorContext,
  });

  const storedVerdict: WebsiteVerificationVerdict = verdict.verified
    ? { ...verdict, html: html.slice(0, 80_000), text: text.slice(0, 24_000) }
    : verdict;

  verifyCache.set(cacheKey, storedVerdict, VERIFY_CACHE_TTL_MS);
  return storedVerdict;
}

async function resolveViaClearbitSuggest(cleanName: string, normName: string, targetCountryCode?: string): Promise<string> {
  const known = lookupKnownCorporateDomain(normName);
  if (known) return known;

  if (normName.length < 5 || GENERIC_NON_UNIQUE_TERMS.has(normName)) return '';

  try {
    const res = await fetch(
      `https://autocomplete.clearbit.com/v1/companies/suggest?query=${encodeURIComponent(cleanName)}`,
      { signal: AbortSignal.timeout(3000) },
    );
    if (!res.ok) return '';
    const items = (await res.json()) as Array<{ name?: string; domain?: string }>;
    const nameTokens = normName.split(' ').filter((w) => w.length >= 3);
    const compactNorm = normName.replace(/\s+/g, '');
    for (const item of items) {
      const candDomain = normalizeDomain(item.domain);
      if (!candDomain || isNonBrandDirectoryHost(candDomain)) continue;
      // Reject Clearbit hits whose ccTLD belongs to a different country than the target market (e.g. viacolor.com.br for SE)
      const candCcTld = inferCountryFromCcTld(candDomain);
      if (targetCountryCode && candCcTld && candCcTld !== targetCountryCode.toUpperCase()) continue;
      // Only accept consumer/commercial TLDs during automated guess and skip off-industry/SaaS/photo/finance entities
      if (!/\.(com|co|eco|ca|io|us|shop|store|de|fr|it|es|pt|nl|be|at|ch|ie|lu|mc|li|mt|sm|ad|va|pl|se|no|dk|fi|is|ee|lv|lt|gr|cy|cz|sk|hu|ro|bg|hr|si|rs|ba|me|mk|al|ua|md|by|uk|au|jp|kr|sg|my|th|id|ph|vn|ae|sa|eg|dz|ma|tr|mx|br|eu)$/i.test(candDomain)) continue;
      if (OFF_INDUSTRY_DOMAIN_OR_NAME_RE.test(`${item.name || ''} ${candDomain.replace(/[.-]/g, ' ')}`)) {
        continue;
      }
      // Reject domains containing obvious non-CPG stems like "photography", "homeswap", "meet..."
      if (/(photography|homeswap|seo|saas|software|analytics|dental|realty|mortgage)/i.test(candDomain)) {
        continue;
      }
      const candNorm = normalizeCompanyName(item.name || '');
      const exactOrAllTokens =
        candNorm === normName ||
        (nameTokens.length >= 2 && nameTokens.every((t) => candNorm.includes(t)));
      const domainStem = candDomain.split('.')[0].replace(/[^a-z0-9]/g, '');
      const exactStemMatch = compactNorm.length >= 4 && domainStem === compactNorm;
      const prefixStemMatch = compactNorm.length >= 9 && domainStem.startsWith(compactNorm);
      if (exactOrAllTokens || exactStemMatch || prefixStemMatch) {
        return candDomain;
      }
    }
  } catch {
    // Clearbit suggest optional
  }
  return '';
}

export async function resolveEntityWebsiteAndLinkedin(
  companyOrBrandName: string,
  extraContext = 'laundry cleaning',
  options: { includeLinkedin?: boolean; countryCode?: string; skipLiveVerify?: boolean } = {},
): Promise<ResolvedEntityLinks> {
  const cleanName = companyOrBrandName.trim();
  const norm = normalizeCompanyName(cleanName);
  if (!norm) return { website: '', domain: '', linkedinUrl: '', websiteVerified: false };

  const market = getCountryMarket(options.countryCode);
  const preferCountrySearch = Boolean(market && market.code !== 'US');
  const allowDistributorContext = /\b(distributor|importer|supply|wholesale|gov|contract)\b/i.test(extraContext);

  let domain = '';
  let website = '';
  let websiteVerified = false;
  let linkedinUrl = '';

  // 1. Curated corporate domain overrides (pre-verified)
  const knownDomain = lookupKnownCorporateDomain(norm);
  if (knownDomain) {
    domain = knownDomain;
    website = `https://${knownDomain}`;
    websiteVerified = true;
  }

  // 2. Collect candidate domains (SearXNG first for non-US markets, Clearbit as candidate — never trusted unverified!)
  if (!domain) {
    const candidateQueue: string[] = [];
    const pushCand = (d: string) => {
      const clean = normalizeDomain(d);
      if (clean && !isNonBrandDirectoryHost(clean) && !candidateQueue.includes(clean)) {
        candidateQueue.push(clean);
      }
    };

    const ctxQuery = market ? `${market.localSearchContext}` : extraContext;
    const [cbResult, searchHits] = await Promise.all([
      !preferCountrySearch ? resolveViaClearbitSuggest(cleanName, norm, market?.code) : Promise.resolve(''),
      searchSearxng(`"${cleanName}" ${ctxQuery}`, 8).catch(() => []),
    ]);
    if (cbResult) pushCand(cbResult);

    const nameTokens = norm.split(' ').filter((w) => w.length >= 3);
    const ccMatched: string[] = [];
    const genericMatched: string[] = [];
    for (const hit of searchHits) {
      let host = '';
      try {
        host = new URL(hit.url).hostname.toLowerCase().replace(/^www\./, '');
      } catch {
        continue;
      }
      const cleanDom = normalizeDomain(host);
      if (!cleanDom || isNonBrandDirectoryHost(cleanDom)) continue;

      const haystack = `${cleanDom} ${hit.title} ${hit.content}`.toLowerCase();
      if (OFF_INDUSTRY_DOMAIN_OR_NAME_RE.test(haystack) || /(photography|homeswap|seo|saas|software|analytics)/i.test(cleanDom)) {
        continue;
      }
      const hostStem = cleanDom.split('.')[0].replace(/[^a-z0-9]/g, '');
      const tokenHits = nameTokens.filter((tok) => haystack.includes(tok)).length;
      const hostMatchesName =
        nameTokens.some((tok) => hostStem.includes(tok)) ||
        (norm.replace(/\s+/g, '').length >= 4 && hostStem.includes(norm.replace(/\s+/g, '').slice(0, 6)));
      const domainRelevant =
        CORE_CLEANING_INDUSTRY_RE.test(haystack) ||
        (allowDistributorContext && DISTRIBUTOR_INDUSTRY_RE.test(haystack));

      if (domainRelevant && hostMatchesName && (tokenHits > 0 || /[^\x00-\x7F]/.test(cleanName))) {
        const candCcTld = inferCountryFromCcTld(cleanDom);
        if (market && candCcTld && candCcTld !== market.code && !cleanDom.endsWith('.eu')) {
          const bothEu = EU_MARKET_SET.has(market.code) && EU_MARKET_SET.has(candCcTld);
          const bothAnz = ANZ_MARKET_SET.has(market.code) && ANZ_MARKET_SET.has(candCcTld);
          if (!bothEu && !bothAnz) continue;
        }
        const matchesCcTld = market?.ccTlds.some((tld) => cleanDom.endsWith(tld)) ?? false;
        if (matchesCcTld) ccMatched.push(cleanDom);
        else genericMatched.push(cleanDom);
      }
    }
    for (const d of [...ccMatched, ...genericMatched]) pushCand(d);

    if (preferCountrySearch && candidateQueue.length === 0) {
      const cb = await resolveViaClearbitSuggest(cleanName, norm, market?.code);
      if (cb) pushCand(cb);
    }

    const topCands = candidateQueue.slice(0, 3);
    if (options.skipLiveVerify && topCands.length > 0) {
      domain = topCands[0];
      website = `https://${topCands[0]}`;
      websiteVerified = false;
    } else if (topCands.length > 0) {
      const verdicts = await Promise.all(
        topCands.map((cand) =>
          verifyCandidateWebsite(cand, cleanName, {
            expectedCountryCode: market?.code,
            allowDistributorContext,
          }),
        ),
      );
      const best = verdicts.find((v) => v.verified && v.finalDomain);
      if (best && best.finalDomain) {
        domain = best.finalDomain;
        website = best.finalUrl || `https://${best.finalDomain}`;
        websiteVerified = true;
      }
    }
  }

  if (options.includeLinkedin) {
    try {
      const liHits = await searchSearxng(`site:linkedin.com/company "${cleanName}"`, 5);
      for (const hit of liHits) {
        if (/^https:\/\/(?:[a-z]+\.)?linkedin\.com\/company\/[a-z0-9_-]+/i.test(hit.url)) {
          linkedinUrl = hit.url.split('?')[0];
          break;
        }
      }
    } catch {
      // best-effort LinkedIn company resolution
    }
  }

  return { website, domain, linkedinUrl, websiteVerified };
}

/**
 * Mandatory dual verification gate for EVERY discovered opportunity:
 * 1) Verifies that the official website genuinely belongs to the brand and industry (clears or replaces invalid sites);
 * 2) Audits homepage + About/FAQ/Manufacturing subpages (plus search fallback when no site) for own-factory
 *    (`SELF_MANUFACTURER`) and FMCG giant ownership (`EXCLUDED_GIANT`) disclosures.
 */
export async function auditBrandWebsiteAndFactory(input: {
  brandName: string;
  currentDomain?: string | null;
  countryCode?: string | null;
  allowDistributorContext?: boolean;
  allowSearchFallback?: boolean;
  skipWebsiteReResolve?: boolean;
  hasVerifiedStorefrontSkus?: boolean;
  domainLocked?: boolean;
}): Promise<BrandWebsiteAndFactoryAuditResult> {
  const brandName = input.brandName.trim();
  const initialDom = normalizeDomain(input.currentDomain);
  const countryCode = (input.countryCode || '').toUpperCase().trim() || undefined;
  const allowDistributorContext = Boolean(input.allowDistributorContext);
  const checkedSubpages: string[] = [];

  // 0. Fast rule check before any network call
  const initialGiant = detectGiantParent(brandName, initialDom);
  if (initialGiant.isGiant) {
    return {
      domain: initialDom,
      website: initialDom ? `https://${initialDom}` : '',
      linkedinUrl: '',
      websiteVerified: false,
      websiteReason: 'EXCLUDED_GIANT',
      websiteChanged: false,
      factoryStatus: 'EXCLUDED_GIANT',
      factoryAuditMethod: 'RULE_MATCH',
      factoryEvidence: initialGiant.reason,
      giantParent: initialGiant.parent,
      checkedSubpages,
    };
  }
  const initialSelfMfg = detectSelfManufacturer(brandName, initialDom);
  if (initialSelfMfg.isSelfMfg) {
    return {
      domain: initialDom,
      website: initialDom ? `https://${initialDom}` : '',
      linkedinUrl: '',
      websiteVerified: false,
      websiteReason: 'SELF_MANUFACTURER',
      websiteChanged: false,
      factoryStatus: 'SELF_MANUFACTURER',
      factoryAuditMethod: 'RULE_MATCH',
      factoryEvidence: initialSelfMfg.reason,
      giantParent: '',
      checkedSubpages,
    };
  }

  // 1. Official Website Verification Gate
  let domain = '';
  let website = '';
  let linkedinUrl = '';
  let websiteVerified = false;
  let websiteReason = 'NOT_FOUND';
  let homepageHtml = '';
  let homepageText = '';

  if (initialDom) {
    const verdict = await verifyCandidateWebsite(initialDom, brandName, {
      expectedCountryCode: countryCode,
      allowDistributorContext,
    });
    if (verdict.verified && verdict.finalDomain) {
      domain = verdict.finalDomain;
      website = verdict.finalUrl || `https://${verdict.finalDomain}`;
      websiteVerified = true;
      websiteReason = verdict.reason;
      homepageHtml = verdict.html || '';
      homepageText = verdict.text || '';
    } else if (
      input.domainLocked ||
      (verdict.disposition === 'SOFT_UNREACHABLE' &&
        (input.hasVerifiedStorefrontSkus ||
          /^HTTP_(?:0|403|429|5\d\d)$/.test(verdict.reason) ||
          verdict.reason === 'WAF_CHALLENGE_UNVERIFIED'))
    ) {
      // Preserve an existing valid/locked domain when audit only hit WAF/403 or JS-thin homepage
      // (or when structured SKUs from this exact domain already proved industry relevance).
      domain = initialDom;
      website = `https://${initialDom}`;
      websiteVerified = Boolean(input.domainLocked || input.hasVerifiedStorefrontSkus);
      websiteReason = input.domainLocked
        ? 'LOCKED_BY_USER'
        : input.hasVerifiedStorefrontSkus
          ? 'VERIFIED_BY_SKUS'
          : `RETAINED_${verdict.reason}`;
      homepageHtml = verdict.html || '';
      homepageText = verdict.text || '';
    } else {
      websiteReason = `CLEARED_${verdict.reason}`;
    }
  }

  if (!websiteVerified && !input.skipWebsiteReResolve) {
    const market = getCountryMarket(countryCode);
    const resolved = await resolveEntityWebsiteAndLinkedin(
      brandName,
      market ? market.localSearchContext : allowDistributorContext ? 'cleaning wholesale distributor' : 'laundry cleaning',
      { countryCode },
    );
    if (resolved.websiteVerified && resolved.domain) {
      domain = resolved.domain;
      website = resolved.website;
      linkedinUrl = resolved.linkedinUrl;
      websiteVerified = true;
      websiteReason = 'VERIFIED_RESOLVED';
      const v2 = await verifyCandidateWebsite(domain, brandName, {
        expectedCountryCode: countryCode,
        allowDistributorContext,
      });
      homepageHtml = v2.html || '';
      homepageText = v2.text || '';
    }
  }

  const websiteChanged = domain !== initialDom;

  // Re-check giant / self-manufacturer rules against resolved final domain
  const domainGiant = detectGiantParent(brandName, domain);
  if (domainGiant.isGiant) {
    return {
      domain,
      website,
      linkedinUrl,
      websiteVerified,
      websiteReason,
      websiteChanged,
      factoryStatus: 'EXCLUDED_GIANT',
      factoryAuditMethod: 'RULE_MATCH',
      factoryEvidence: domainGiant.reason,
      giantParent: domainGiant.parent,
      checkedSubpages,
    };
  }
  const domainSelfMfg = detectSelfManufacturer(brandName, domain);
  if (domainSelfMfg.isSelfMfg) {
    return {
      domain,
      website,
      linkedinUrl,
      websiteVerified,
      websiteReason,
      websiteChanged,
      factoryStatus: 'SELF_MANUFACTURER',
      factoryAuditMethod: 'RULE_MATCH',
      factoryEvidence: domainSelfMfg.reason,
      giantParent: '',
      checkedSubpages,
    };
  }

  // 2A. Own-factory & giant-ownership check on verified website homepage
  if (websiteVerified && domain) {
    if (!homepageText) {
      try {
        const res = await safePublicFetch(`https://${domain}`, { timeoutMs: 6500 });
        if (res.status >= 200 && res.status < 400) {
          homepageHtml = res.body;
          homepageText = htmlToText(res.body).slice(0, 30_000);
        }
      } catch {
        // homepage already verified or best-effort
      }
    }

    const homeGiant = detectGiantOwnershipDisclosure(homepageText);
    if (homeGiant.isGiant) {
      return {
        domain,
        website,
        linkedinUrl,
        websiteVerified,
        websiteReason,
        websiteChanged,
        factoryStatus: 'EXCLUDED_GIANT',
        factoryAuditMethod: 'WEBSITE_HOMEPAGE',
        factoryEvidence: homeGiant.reason,
        giantParent: homeGiant.parent,
        checkedSubpages,
      };
    }

    const homeMfg = detectSelfManufacturer(brandName, domain, homepageText);
    if (homeMfg.isSelfMfg) {
      return {
        domain,
        website,
        linkedinUrl,
        websiteVerified,
        websiteReason,
        websiteChanged,
        factoryStatus: 'SELF_MANUFACTURER',
        factoryAuditMethod: 'WEBSITE_HOMEPAGE',
        factoryEvidence: homeMfg.reason,
        giantParent: '',
        checkedSubpages,
      };
    }

    // 2B. Inspect About / FAQ / Story / Manufacturing / Company subpages (top 4 in parallel)
    const meta = homepageHtml ? extractHtmlMetadata(homepageHtml) : null;
    const discoveredAbout = meta?.discoveredSubpaths?.aboutPaths || [];
    const subpaths = [
      ...new Set([
        ...discoveredAbout,
        '/about',
        '/about-us',
        '/pages/about',
        '/pages/our-story',
        '/pages/faq',
        '/manufacturing',
        '/sustainability',
        '/company',
      ]),
    ].slice(0, 4);

    const origin = `https://${domain}`;
    const results = await Promise.allSettled(
      subpaths.map(async (subPath) => {
        const res = await safePublicFetch(`${origin}${subPath}`, { timeoutMs: 4500 });
        return { subPath, res };
      }),
    );

    let subpageText = '';
    for (const r of results) {
      if (r.status !== 'fulfilled' || r.value.res.status !== 200) continue;
      checkedSubpages.push(r.value.subPath);
      subpageText += ' ' + htmlToText(r.value.res.body).slice(0, 35_000);
    }

    if (subpageText.trim()) {
      const subGiant = detectGiantOwnershipDisclosure(subpageText);
      if (subGiant.isGiant) {
        return {
          domain,
          website,
          linkedinUrl,
          websiteVerified,
          websiteReason,
          websiteChanged,
          factoryStatus: 'EXCLUDED_GIANT',
          factoryAuditMethod: 'WEBSITE_SUBPAGES',
          factoryEvidence: subGiant.reason,
          giantParent: subGiant.parent,
          checkedSubpages,
        };
      }
      const subMfg = detectSelfManufacturer(brandName, domain, subpageText);
      if (subMfg.isSelfMfg) {
        return {
          domain,
          website,
          linkedinUrl,
          websiteVerified,
          websiteReason,
          websiteChanged,
          factoryStatus: 'SELF_MANUFACTURER',
          factoryAuditMethod: 'WEBSITE_SUBPAGES',
          factoryEvidence: subMfg.reason,
          giantParent: '',
          checkedSubpages,
        };
      }
      return {
        domain,
        website,
        linkedinUrl,
        websiteVerified,
        websiteReason,
        websiteChanged,
        factoryStatus: 'CLEAR_NO_OWN_FACTORY',
        factoryAuditMethod: 'WEBSITE_SUBPAGES',
        factoryEvidence: `已核验官网首页及 ${checkedSubpages.length} 个关于/FAQ子页，未检出自有工厂或巨头归属`,
        giantParent: '',
        checkedSubpages,
      };
    }

    if (homepageText.trim().length >= 200) {
      return {
        domain,
        website,
        linkedinUrl,
        websiteVerified,
        websiteReason,
        websiteChanged,
        factoryStatus: 'CLEAR_NO_OWN_FACTORY',
        factoryAuditMethod: 'WEBSITE_HOMEPAGE',
        factoryEvidence: '已核验官网首页内容，未检出自有工厂或巨头归属',
        giantParent: '',
        checkedSubpages,
      };
    }
  }

  // 2C. Search-based own-factory & giant-ownership fallback when website is absent or returned thin text
  if (input.allowSearchFallback !== false) {
    try {
      const cleanQ = brandName.replace(/"/g, '').trim();
      if (cleanQ.length >= 3) {
        const hits = await searchSearxng(
          `"${cleanQ}" ("manufacturing facility" OR "own factory" OR "manufacturing plant" OR "owned by" OR "subsidiary of") (detergent OR laundry OR cleaning OR household)`,
          5,
        );
        const cleanLower = cleanQ.toLowerCase();
        const sigTokens = normalizeCompanyName(cleanQ)
          .split(' ')
          .filter((t) => t.length >= 3 && !GENERIC_NON_UNIQUE_TERMS.has(t));
        const matchedSnippets = hits
          .map((h) => `${h.title} ${h.content}`)
          .filter((txt) => {
            const lower = txt.toLowerCase();
            if (lower.includes(cleanLower)) return true;
            return sigTokens.length > 0 && sigTokens.every((t) => lower.includes(t));
          })
          .join(' \n ');

        if (matchedSnippets) {
          const searchGiant = detectGiantOwnershipDisclosure(matchedSnippets);
          if (searchGiant.isGiant) {
            return {
              domain,
              website,
              linkedinUrl,
              websiteVerified,
              websiteReason,
              websiteChanged,
              factoryStatus: 'EXCLUDED_GIANT',
              factoryAuditMethod: 'SEARCH_CHECK',
              factoryEvidence: searchGiant.reason,
              giantParent: searchGiant.parent,
              checkedSubpages,
            };
          }
          const searchMfg = detectSelfManufacturer(brandName, domain, matchedSnippets);
          if (searchMfg.isSelfMfg) {
            return {
              domain,
              website,
              linkedinUrl,
              websiteVerified,
              websiteReason,
              websiteChanged,
              factoryStatus: 'SELF_MANUFACTURER',
              factoryAuditMethod: 'SEARCH_CHECK',
              factoryEvidence: searchMfg.reason,
              giantParent: '',
              checkedSubpages,
            };
          }
        }
      }
    } catch {
      // search fallback best-effort
    }
  }

  return {
    domain,
    website,
    linkedinUrl,
    websiteVerified,
    websiteReason,
    websiteChanged,
    factoryStatus: 'CLEAR_NO_OWN_FACTORY',
    factoryAuditMethod: websiteVerified ? 'WEBSITE_HOMEPAGE' : 'SEARCH_CHECK',
    factoryEvidence: websiteVerified
      ? '已核验官网内容，未检出自有工厂或巨头归属'
      : '已完成品牌规则与公开检索核验，未检出自有工厂（官网未核验，已留空）',
    giantParent: '',
    checkedSubpages,
  };
}
