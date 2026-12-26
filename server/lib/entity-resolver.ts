import { detectBlockedOrThinHtml, isBrowserFetchEnabled, safeBrowserRender } from './browser-fetch.ts';
import { TtlLruCache } from './concurrency.ts';
import { getCountryMarket } from './country-markets.ts';
import {
  detectGiantOwnershipDisclosure,
  detectGiantParent,
  detectSelfManufacturer,
  extractSourcingRequest,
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
  pageUrl?: string;
}

export interface BrandWebsiteAndFactoryAuditResult {
  domain: string;
  website: string;
  linkedinUrl: string;
  websiteVerified: boolean;
  websiteReason: string;
  websiteChanged: boolean;
  factoryStatus: 'UNKNOWN' | 'SELF_MANUFACTURER' | 'EXCLUDED_GIANT';
  factoryAuditMethod: 'RULE_MATCH' | 'WEBSITE_HOMEPAGE' | 'WEBSITE_SUBPAGES' | 'SEARCH_CHECK';
  factoryEvidence: string;
  giantParent: string;
  checkedSubpages: string[];
  sourcingRequest?: ReturnType<typeof extractSourcingRequest>;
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
  'proofed': 'liveproofed.com',
};

const GENERIC_NON_UNIQUE_TERMS = new Set(['pods', 'sheets', 'laundry', 'soap', 'clean', 'fresh', 'pure', 'eco', 'home']);

const BLOCKED_LINKEDIN_COMPANY_SLUGS = new Set([
  'linkedin', 'share', 'mycompany', 'about', 'jobs', 'posts', 'company',
  'shopify', 'squarespace', 'wix', 'wordpress', 'woocommerce', 'bigcommerce', 'webflow', 'magento',
  'amazon', 'faire', 'ebay', 'walmart', 'target', 'etsy', 'alibaba', 'aliexpress',
  'facebook', 'meta', 'instagram', 'tiktok', 'youtube', 'twitter', 'x', 'pinterest', 'reddit',
  'google', 'apple', 'microsoft', 'stripe', 'paypal', 'klaviyo', 'mailchimp', 'hubspot', 'zendesk',
  'cloudflare', 'aws', 'vercel', 'netlify', 'github', 'notion', 'slack', 'zoom', 'canva',
]);

const KNOWN_HOMONYM_LINKEDIN_SLUGS = new Set([
  'proofed', // Outsourced content editing & proofreading company (not Proofed! laundry sheets)
  'freddie-mac',
  'aera-technology',
  'freycommodities',
  'ecomax-engineering',
  'nice-film',
  'poesie-app',
  'presto-soft',
  'love-home-swap',
  'carley-coaching',
  'magellan-midstream-partners',
  'charles-river-canoe-',
  'charles-river-canoe',
  'sudarshan-chemical-industries-ltd.',
  'sudarshan-chemical-industries-ltd',
  'izhaandispatchservices',
  'entrepreneur-media',
  'al-safi-danone',
  'molly-maid-corporate-usa',
  'sweaty-betty',
  'involve-audio',
  'corporate-visions-inc-',
  'corporate-visions-inc',
  'planet', // Planet Labs satellite imaging
  'wildfire',
]);

const OFF_INDUSTRY_COMPANY_LINKEDIN_RE =
  /\b(proofread(?:ing|er)?|copyedit(?:ing|or)?|content\s+edit(?:ing|or)|editing\s+(?:services?|company|agency|ai)|editorial\s+services?|outsourced\s+content|publishing|publisher|media\s+(?:group|company|agency|network)|film\s*(?:studio|production)?|motion\s+picture|cinema|music|records|audio|podcast|software|saas|tech(?:nology|nologies)?|analytics|cloud|cybersecurity|fintech|crypto|blockchain|mortgage|freddie\s*mac|bank(?:ing)?|financial\s+services?|investment|capital|ventures|insurance|real\s*estate|realty|home\s*swap|law\s*firm|attorney|legal\s+services?|consulting|advisory|coaching|staffing|recruiting|accounting|engineering|commodities|midstream|pipeline|oil\s*(?:&|and)\s*gas|mining|aerospace|aircraft|aviation|satellite|defense|automotive|motors|dealership|healthcare|health\s*care|clinic|hospital|dental|medical|nursing|assisted\s+living|wellness\s+center|bakery|bread\s*co|restaurant|cafe|brewing|brewery|winery|spirits|zero[- ]?proof|non[- ]?alcoholic|airline|travel|canoe|kayak|dispatch|trucking|freight|agricultural|agroplus|textile\s+technology|apparel|sportswear|activewear|fashion|gaming|esports|church|ministry|university|college|school|academy)\b/gi;

const OFF_INDUSTRY_LINKEDIN_SLUG_RE =
  /(?:^|[-_.])(film|movies?|app|soft|software|tech|technology|technologies|engineering|commodities|freddie-mac|home-swap|coaching|dispatch|midstream|canoe|aircrafts?|agroplus|agricultural|english-corner|corporate-visions|audio|wellness-center|molly-maid|sweaty-betty|textile-technology|danone|media|publishing|editing|proofreading|bakery|bread|brewing|brewery|realty|mortgage|bank|ventures|capital|consulting|recruiting|staffing|clinic|hospital|dental|motors|automotive|aviation|aerospace|gaming|esports|jobs)(?:$|[-_.])/i;

const GENERIC_BRAND_STOP_TOKENS = new Set([
  'the', 'and', 'for', 'with', 'inc', 'llc', 'ltd', 'corp', 'corporation', 'co', 'company',
  'brand', 'brands', 'usa', 'us', 'uk', 'au', 'ca', 'eu', 'global', 'international', 'group',
  'home', 'clean', 'cleaning', 'laundry', 'products', 'shop', 'store', 'official', 'natural', 'naturals',
  'eco', 'green', 'earth', 'pure', 'fresh', 'plus', 'pro', 'care', 'living', 'essentials', 'labs', 'lab',
]);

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
    ? { ...verdict, pageUrl: finalUrl, html: html.slice(0, 80_000), text: text.slice(0, 24_000) }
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
      const anchor = domain
        ? `("${domain}" OR laundry OR cleaning OR detergent OR household OR fragrance OR soap)`
        : allowDistributorContext
          ? `(wholesale OR distributor OR janitorial OR sanitation OR cleaning OR supermarket)`
          : `(laundry OR cleaning OR detergent OR household OR fragrance OR soap OR homecare)`;
      const liHits = await searchSearxng(`site:linkedin.com/company "${cleanName}" ${anchor}`, 5);
      for (const hit of liHits) {
        const verdict = evaluateCompanyLinkedinSearchHit({
          brandName: cleanName,
          domain,
          url: hit.url,
          title: hit.title,
          content: hit.content,
          allowDistributorContext,
        });
        if (verdict.accepted && verdict.url) {
          linkedinUrl = verdict.url;
          break;
        }
      }
    } catch {
      // best-effort LinkedIn company resolution
    }
  }

  return { website, domain, linkedinUrl, websiteVerified };
}

function extractLinkedinCompanySlug(rawUrl: string): string {
  const cleanUrl = (rawUrl || '').split('?')[0].trim();
  const m = cleanUrl.match(/^https?:\/\/(?:[a-z]+\.)?linkedin\.com\/company\/([a-z0-9_.-]+)/i);
  if (!m) return '';
  return m[1].replace(/\/+$/, '').toLowerCase();
}

function hasUnmatchedOffIndustryTerm(text: string, brandNameLower: string): boolean {
  const matches = text.matchAll(OFF_INDUSTRY_COMPANY_LINKEDIN_RE);
  for (const m of matches) {
    const term = (m[0] || '').trim().toLowerCase();
    if (term && !brandNameLower.includes(term)) {
      return true;
    }
  }
  return false;
}

function checkBrandMatchesLinkedinSlugOrTitle(
  brandName: string,
  domain: string | null | undefined,
  slug: string,
  companyTitle = '',
): { matched: boolean; reason: string } {
  const normBrand = normalizeCompanyName(brandName);
  const brandCompact = normBrand.replace(/\s+/g, '');
  const cleanDom = normalizeDomain(domain || '');
  const domainStem = cleanDom ? cleanDom.split('.')[0].replace(/[^a-z0-9]/g, '') : '';
  const slugClean = slug.replace(/[^a-z0-9]+/g, ' ').trim();
  const slugCompact = slug.replace(/[^a-z0-9]/g, '');
  const slugTokens = slugClean.split(/\s+/).filter((t) => t.length >= 2);
  const titleNorm = normalizeCompanyName(companyTitle);
  const titleCompact = titleNorm.replace(/\s+/g, '');

  if (!slugCompact || slugCompact.length < 2) {
    return { matched: false, reason: 'EMPTY_SLUG' };
  }

  // Exact or near-exact match with domain stem (high confidence, e.g. dropps.com -> dropps, liveblueland -> blueland)
  if (domainStem.length >= 4 && !GENERIC_BRAND_STOP_TOKENS.has(domainStem)) {
    const allowedDomainPrefixes = /^(?:live|get|shop|buy|try|my|the|official|weare)?$/;
    const idx = slugCompact.indexOf(domainStem);
    const cleanPrefixContains =
      idx === 0 || (idx > 0 && allowedDomainPrefixes.test(slugCompact.slice(0, idx)));
    if (
      slugCompact === domainStem ||
      cleanPrefixContains ||
      (slugCompact.length >= 6 &&
        domainStem.includes(slugCompact) &&
        slugCompact.length >= Math.ceil(domainStem.length * 0.75))
    ) {
      return { matched: true, reason: 'DOMAIN_STEM_MATCH' };
    }
  }

  const allBrandTokens = normBrand.split(/\s+/).filter((t) => t.length >= 3);
  const distinctiveTokens = allBrandTokens.filter((t) => !GENERIC_BRAND_STOP_TOKENS.has(t));
  const targetTokens = distinctiveTokens.length > 0 ? distinctiveTokens : allBrandTokens;

  // Exact compact match against normalized brand name
  if (brandCompact.length >= 4 && (slugCompact === brandCompact || (titleCompact && titleCompact === brandCompact))) {
    return { matched: true, reason: 'EXACT_BRAND_MATCH' };
  }

  // Multi-word brand: require majority of distinctive tokens (prevents "Marleys Monsters" -> "marley", "Rockin Green" -> "rockin", "Nature Clean" -> "force-of-nature-clean")
  if (targetTokens.length >= 2) {
    const slugMatches = targetTokens.filter((t) => slugCompact.includes(t) || slugTokens.includes(t));
    const titleMatches = titleNorm ? targetTokens.filter((t) => titleNorm.includes(t)) : [];
    const needed = Math.min(2, targetTokens.length);
    const slugAllMatched = slugMatches.length >= needed;
    const titleAllMatched = titleMatches.length >= needed;
    if (slugAllMatched || (titleAllMatched && slugMatches.length >= 1)) {
      // Guard against competitor prefix injection (e.g. "force-of-nature-clean" for "Nature Clean")
      if (slugTokens.length >= targetTokens.length + 2 && !slugClean.startsWith(targetTokens[0])) {
        return { matched: false, reason: 'COMPETITOR_PREFIX_MISMATCH' };
      }
      return { matched: true, reason: 'MULTI_TOKEN_MATCH' };
    }
    return { matched: false, reason: 'MULTI_TOKEN_MISMATCH' };
  }

  // Single-word brand: strict matching so "Freddie" doesn't match "freddie-mac" or "Aera" doesn't match "aera-technology"
  if (targetTokens.length === 1) {
    const tok = targetTokens[0];
    const allowedQualifiers = new Set([
      'inc', 'llc', 'ltd', 'co', 'company', 'usa', 'us', 'uk', 'au', 'ca', 'nz', 'eu', 'hq',
      'clean', 'cleaning', 'laundry', 'home', 'homecare', 'soap', 'fragrance', 'fragrances',
      'detergent', 'detergents', 'deterjan', 'eco', 'products', 'global', 'official', 'live',
      'get', 'shop', 'buy', 'the', 'australia', 'pty', 'group', 'international', 'worldwide',
    ]);
    if (slugCompact === tok && (allBrandTokens.length === 1 || tok.length >= 8)) {
      return { matched: true, reason: 'SINGLE_TOKEN_EXACT' };
    }
    const extraSlugTokens = slugTokens.filter((st) => st !== tok && !st.startsWith(tok));
    const hasTokInSlug = slugTokens.includes(tok) || (tok.length >= 5 && slugCompact.includes(tok));
    if (
      hasTokInSlug &&
      extraSlugTokens.length > 0 &&
      extraSlugTokens.every((st) => allowedQualifiers.has(st))
    ) {
      return { matched: true, reason: 'SINGLE_TOKEN_QUALIFIED' };
    }
    if (titleNorm === tok || (titleNorm.startsWith(`${tok} `) && titleNorm.split(/\s+/).slice(1).every((w) => allowedQualifiers.has(w)))) {
      return { matched: true, reason: 'SINGLE_TOKEN_TITLE' };
    }
    return { matched: false, reason: 'SINGLE_TOKEN_MISMATCH' };
  }

  return { matched: false, reason: 'NO_BRAND_TOKENS' };
}

/**
 * Strict gate for LinkedIn company URLs discovered via web search (SearXNG / Keenable / Brave).
 * Prevents cross-industry homonym misbinding (e.g., Proofed! laundry sheets -> Proofed editing company,
 * Freddie laundry sheets -> Freddie Mac, Aera home fragrance -> Aera Technology).
 */
export function evaluateCompanyLinkedinSearchHit(input: {
  brandName: string;
  domain?: string | null;
  url: string;
  title: string;
  content: string;
  allowDistributorContext?: boolean;
}): { accepted: boolean; url: string; reason: string } {
  const slug = extractLinkedinCompanySlug(input.url);
  if (!slug || /^\d+$/.test(slug) || BLOCKED_LINKEDIN_COMPANY_SLUGS.has(slug)) {
    return { accepted: false, url: '', reason: 'BLOCKED_OR_INVALID_SLUG' };
  }
  const canonicalUrl = `https://www.linkedin.com/company/${slug}`;
  const brandLower = input.brandName.trim().toLowerCase();
  const cleanDom = normalizeDomain(input.domain || '');

  // Strip LinkedIn boilerplate from hit title
  const companyTitle = (input.title || '')
    .replace(/\s*[|\-–—]\s*LinkedIn.*$/i, '')
    .trim();
  const slugSpaced = slug.replace(/[-_.]+/g, ' ').trim();
  const titleAndSlug = `${slugSpaced} ${companyTitle}`.trim();
  const fullHaystack = `${titleAndSlug} ${input.content || ''}`;

  // Match host labels, not substrings of unrelated hosts or URL paths.
  const hosts = `${companyTitle} ${input.content || ''}`.toLowerCase().matchAll(/([\w-]+(?:\.[\w-]+)+)(?:[/?#][^\s]*)?/g);
  const explicitDomainInSnippet = !!cleanDom && Array.from(hosts).some(
    ([, host]) => host === cleanDom || host.endsWith(`.${cleanDom}`),
  );

  // Reject known off-industry homonym slugs unless snippet explicitly cites our verified domain
  if (KNOWN_HOMONYM_LINKEDIN_SLUGS.has(slug) && !explicitDomainInSnippet) {
    return { accepted: false, url: '', reason: 'KNOWN_HOMONYM_SLUG' };
  }

  // Reject slugs or company titles carrying clear off-industry qualifiers
  if (OFF_INDUSTRY_LINKEDIN_SLUG_RE.test(slug) && !explicitDomainInSnippet) {
    const slugMatch = slug.match(OFF_INDUSTRY_LINKEDIN_SLUG_RE)?.[1]?.toLowerCase() || '';
    if (!slugMatch || !brandLower.includes(slugMatch)) {
      return { accepted: false, url: '', reason: 'OFF_INDUSTRY_SLUG' };
    }
  }
  if (hasUnmatchedOffIndustryTerm(titleAndSlug, brandLower) && !explicitDomainInSnippet) {
    return { accepted: false, url: '', reason: 'OFF_INDUSTRY_TITLE' };
  }
  if (hasUnmatchedOffIndustryTerm(fullHaystack, brandLower) && !explicitDomainInSnippet) {
    return { accepted: false, url: '', reason: 'OFF_INDUSTRY_SNIPPET' };
  }

  // Require brand/domain identity match on slug or company title
  const identity = checkBrandMatchesLinkedinSlugOrTitle(input.brandName, cleanDom, slug, companyTitle);
  if (!identity.matched && !explicitDomainInSnippet) {
    return { accepted: false, url: '', reason: identity.reason };
  }

  // Require domain proof OR explicit cleaning/home-care/fragrance (or distributor) industry proof in snippet
  const hasCoreIndustry = CORE_CLEANING_INDUSTRY_RE.test(fullHaystack);
  const hasDistIndustry = Boolean(input.allowDistributorContext && DISTRIBUTOR_INDUSTRY_RE.test(fullHaystack));
  if (!explicitDomainInSnippet && !hasCoreIndustry && !hasDistIndustry) {
    return { accepted: false, url: '', reason: 'NO_INDUSTRY_OR_DOMAIN_PROOF' };
  }

  return { accepted: true, url: canonicalUrl, reason: explicitDomainInSnippet ? 'DOMAIN_VERIFIED' : 'INDUSTRY_AND_BRAND_VERIFIED' };
}

/**
 * Deterministic hygiene auditor for already-stored `brands.linkedin_url` values (used in DB recalibration).
 */
export function auditStoredCompanyLinkedinUrl(input: {
  brandName: string;
  domain?: string | null;
  linkedinUrl: string;
}): { valid: boolean; reason: string } {
  const slug = extractLinkedinCompanySlug(input.linkedinUrl);
  if (!slug || /^\d+$/.test(slug) || BLOCKED_LINKEDIN_COMPANY_SLUGS.has(slug)) {
    return { valid: false, reason: 'BLOCKED_OR_NUMERIC_SLUG' };
  }
  if (KNOWN_HOMONYM_LINKEDIN_SLUGS.has(slug)) {
    return { valid: false, reason: 'KNOWN_HOMONYM_SLUG' };
  }

  const brandLower = input.brandName.trim().toLowerCase();
  const offSlugMatch = slug.match(OFF_INDUSTRY_LINKEDIN_SLUG_RE)?.[1]?.toLowerCase() || '';
  if (offSlugMatch && !brandLower.includes(offSlugMatch)) {
    return { valid: false, reason: `OFF_INDUSTRY_SLUG:${offSlugMatch}` };
  }

  const identity = checkBrandMatchesLinkedinSlugOrTitle(input.brandName, input.domain, slug);
  if (!identity.matched) {
    return { valid: false, reason: identity.reason };
  }

  // Single-word generic / ambiguous brands with NO verified domain should not retain unverified single-word LinkedIn slugs
  const normBrand = normalizeCompanyName(input.brandName);
  const cleanDom = normalizeDomain(input.domain || '');
  if (!cleanDom && normBrand.split(/\s+/).length === 1 && slug.replace(/[^a-z0-9]/g, '') === normBrand && normBrand.length <= 10) {
    return { valid: false, reason: 'AMBIGUOUS_SINGLE_WORD_WITHOUT_DOMAIN' };
  }

  return { valid: true, reason: identity.reason };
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
  let homepageUrl = '';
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
      homepageUrl = verdict.pageUrl || '';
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
      homepageUrl = v2.pageUrl || '';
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
          homepageUrl = res.finalUrl;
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

    let sourcingRequest = extractSourcingRequest(homepageText, homepageUrl, domain);
    let subpageText = '';
    for (const r of results) {
      if (r.status !== 'fulfilled' || r.value.res.status !== 200) continue;
      checkedSubpages.push(r.value.subPath);
      const text = htmlToText(r.value.res.body).slice(0, 35_000);
      sourcingRequest ??= extractSourcingRequest(text, r.value.res.finalUrl, domain);
      subpageText += ' ' + text;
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
        sourcingRequest,
        factoryStatus: 'UNKNOWN',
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
        sourcingRequest,
        factoryStatus: 'UNKNOWN',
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
    factoryStatus: 'UNKNOWN',
    factoryAuditMethod: websiteVerified ? 'WEBSITE_HOMEPAGE' : 'SEARCH_CHECK',
    factoryEvidence: websiteVerified
      ? '已核验官网内容，未检出自有工厂或巨头归属'
      : '官网未核验，生产模式未知',
    giantParent: '',
    checkedSubpages,
  };
}
