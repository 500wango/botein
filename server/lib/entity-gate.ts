import { createHash } from 'node:crypto';
import type pg from 'pg';
import { TtlLruCache } from './concurrency.ts';

const wsExclusionsCache = new TtlLruCache<string, string[]>(64, 60_000);

export function clearWorkspaceExclusionsCache(workspaceId?: string): void {
  if (workspaceId) wsExclusionsCache.delete(workspaceId);
  else wsExclusionsCache.clear();
}
import type { ProductCategory } from '../config.ts';

export type IcpSegment =
  | 'A1_NATIVE'
  | 'A2_ADJACENT'
  | 'B_DISTRIBUTOR'
  | 'EXCLUDED_GIANT'
  | 'SELF_MANUFACTURER'
  | 'BELOW_MOQ'
  | 'REJECTED';

export type SeniorityRole =
  | 'FOUNDER'
  | 'OPS_SUPPLY_CHAIN'
  | 'SOURCING'
  | 'PRODUCT_DEV'
  | 'BUYER'
  | 'WHOLESALE_CHANNEL'
  | 'GENERIC_FALLBACK'
  | 'OTHER_IRRELEVANT';

export type ShipperType = 'FACTORY' | 'TRADING_CO' | 'LOGISTICS' | 'UNKNOWN';
export type TrustTier = 'STRUCTURED_FACT' | 'AGGREGATED_SIGNAL' | 'INFERRED_HYPOTHESIS';

interface GiantRule {
  parent: string;
  names: RegExp;
  domains: string[];
}

const FMCG_GIANT_RULES: GiantRule[] = [
  {
    parent: 'Procter & Gamble (P&G)',
    names: /\b(procter\s*&?\s*gamble|p&g|tide\b|gain\b|ariel\b|bold\s+(?:2in1|all\s*in|platinum|pods|washing|detergent|gel)|dash\s+(?:pods|all\s*in|lessive|detersivo|detergent|washing)|daz\b|lenor\b|fairy\b|downy\b|bounce\b|cascade\b|dawn\b|9\s*elements|dreft|ivory\s*snow|febreze|swiffer|mr\.?\s*clean|アリエール|ボールド|レノア)\b|^(?:bold|dash)$|(?:アリエール|ボールド|レノア|ダウニー)/i,
    domains: ['pg.com', 'tide.com', 'gain.com', 'ariel.co.uk', 'ariel.de', 'ariel.fr', 'bold.co.uk', 'cascadeclean.com', 'downy.com', 'lenor.de', '9elements.com', 'febreze.com', 'swiffer.com', 'mrclean.com'],
  },
  {
    parent: 'Henkel AG',
    names: /\b(henkel|persil|perwoll\b|spee\b|weißer\s*riese|weisser\s*riese|le\s*chat\b|x-?tra\s+(?:lessive|pods|caps|laundry|detergent)|dixan\b|vernel\b|all\s*free\s*clear|all\s*detergent|snuggle|purex|sun\s*detergent|cold\s*power|dynamo\b|somat\b|bref\b|pril\b)\b|(?:퍼실)/i,
    domains: ['henkel.com', 'persillaundry.com', 'persil.de', 'persil.fr', 'perwoll.de', 'perwoll.si', 'all-laundry.com', 'snuggle.com', 'purex.com', 'spee.com', 'weisserriese.de', 'dixan.it', 'coldpower.com.au'],
  },
  {
    parent: 'Unilever',
    names: /\b(unilever|seventh\s*generation|omo\b|skip\s+(?:lessive|ultimate|capsules|pods|detergent)|coral\s+(?:waschmittel|optimal|black|color|pods|capsules)|surf\s+(?:laundry|excel|pods|capsules|washing|detergent)|comfort\s*fabric|love\s+home\s+and\s+planet|breeze\s+(?:power|detergent|capsules|pods|liquid|excel)|rinso\b|robijn\b|sunil\b|ala\s*deter|via\s+(?:color|colour|duo|sensitive|white|black|tvätt|vask))\b|^(?:k[öø]p\s+|kj[øö]p\s+)?(?:via|neutral|skip|coral|surf|breeze|love\s+home)(?:\s+(?:color|colour|duo|sensitive|white|black|tvätt|vask|laundry|detergent|kapsler|pods?))?$/i,
    domains: ['unilever.com', 'seventhgeneration.com', 'lovehomeandplanet.com', 'omo.com', 'omo.com.au', 'skip.fr', 'coral.de', 'robijn.nl', 'via.se', 'via.no', 'neutral.no', 'neutral.se', 'neutral.dk', 'neutral.nl'],
  },
  {
    parent: 'SC Johnson',
    names: /\b(sc\s*johnson|s\.c\.\s*johnson|mrs\.?\s*meyer'?s|method\s*home|method\s*products|ecover)\b/i,
    domains: ['scjohnson.com', 'mrsmeyers.com', 'methodhome.com', 'ecover.com'],
  },
  {
    parent: 'Church & Dwight',
    names: /\b(church\s*&?\s*dwight|arm\s*&?\s*hammer|oxiclean|xtra\s*laundry)\b/i,
    domains: ['churchdwight.com', 'armandhammer.com', 'oxiclean.com'],
  },
  {
    parent: 'The Clorox Company',
    names: /\b(clorox|pine-sol|green\s*works|formula\s*409)\b/i,
    domains: ['clorox.com', 'thecloroxcompany.com'],
  },
  {
    parent: 'Reckitt Benckiser',
    names: /\b(reckitt|finish\s*powerball|finish\s*dish|finish\b|lysol|woolite|air\s*wick|resolve\s*stain|vanish\b|calgon\b)\b/i,
    domains: ['reckitt.com', 'finishdishwashing.com', 'lysol.com', 'woolite.us', 'vanish.co.uk'],
  },
  {
    parent: 'Colgate-Palmolive',
    names: /\b(colgate-palmolive|palmolive|suavitel|ajax\b|fabuloso|soupline|cajoline)\b/i,
    domains: ['colgatepalmolive.com', 'palmolive.com'],
  },
  {
    parent: 'Kao / Lion (Japan FMCG Giants)',
    names: /\b(kao\s*corp|kao\s*attack|attack\s*zero|attack\s*3d|magiclean|lion\s*corp|super\s*nanox|nanox\b|top\s*super\s*nanox|humming\b)\b|(?:花王|アタック|ライオン|ナノックス|トップ\s*スーパー|ハミング)/i,
    domains: ['kao.com', 'kao.co.jp', 'lion.co.jp', 'attack-kao.com'],
  },
  {
    parent: 'LG H&H / Aekyung (Korea FMCG Giants)',
    names: /\b(lg\s*household|lg\s*h&h|fiji\s*(?:power|sheet|capsule|detergent)|aekyung|liq\s*(?:detergent|capsule)|spark\s*detergent)\b|(?:엘지생활건강|lg생활건강|애경|테크\s*세제|피지\s*(?:캡슐|세제)|리큐|스파크\s*세제|샤프란)/i,
    domains: ['lghnh.com', 'aekyung.co.kr'],
  },
  {
    parent: 'Amway / Industrial Chemical & Mega Retail Private Labels',
    names: /\b(amway|ecolab|sysco\b|zep\s*manufacturing|acuity\s*brands|kirkland\s*signature|costco\s*wholesale|great\s*value|walmart\b|up\s*&\s*up|target\s*(?:brands|corporation)|amazon\.com\s*services|amazon\s*basics|whole\s*foods(?:\s*market)?|presto!|sam'?s\s*west|member'?s\s*mark|berkley\s*jensen|bj'?s\s*wholesale|cvs\s*health|walgreens\b|kroger\b|tesco\b|sainsbury'?s|morrisons\b|marks\s*(?:&|and)\s*spencer|m&s\b|asda\b|aldi\b|tandil\b|almat\b|lidl\b|formil\b|carrefour\b|e\.?leclerc|auchan\b|mercadona|bosque\s*verde|denkmit|dm-?drogerie|rossmann|domol\b|rewe\b|edeka\b|gut\s*&\s*günstig|woolworths\b|coles\b|topvalu|aeon\b|seven\s*&\s*i|boots\s*uk|dollar\s*general|dollar\s*tree|family\s*dollar|kimberly-clark|bissell\s*homecare|whirlpool\s*corporation|kraft\s*heinz)\b|(?:トップバリュ|イオン(?:リテール|株式会社|トップバリュ|モール))/i,
    domains: ['amway.com', 'ecolab.com', 'sysco.com', 'zep.com', 'costco.com', 'walmart.com', 'target.com', 'amazon.com', 'wholefoodsmarket.com', 'bjs.com', 'cvs.com', 'walgreens.com', 'kroger.com', 'samsclub.com', 'tesco.com', 'morrisons.com', 'morrisons-corporate.com', 'marksandspencer.com', 'aldi.us', 'aldi.co.uk', 'aldi-sued.de', 'aldi-nord.de', 'lidl.com', 'lidl.de', 'asda.com', 'carrefour.com', 'carrefour.fr', 'e.leclerc', 'auchan.fr', 'mercadona.es', 'dm.de', 'rossmann.de', 'rewe.de', 'edeka.de', 'woolworths.com.au', 'coles.com.au', 'aeon.info', 'dollargeneral.com', 'dollartree.com'],
  },
];

const NON_BRAND_HOST_SUFFIXES = [
  'amazon.com', 'amazon.co.uk', 'amazon.de', 'amazon.fr', 'amazon.it', 'amazon.es', 'amazon.ca',
  'amazon.com.au', 'amazon.co.jp', 'amazon.nl', 'amazon.com.be', 'amazon.pl', 'amazon.se', 'amazon.sg', 'amazon.ae',
  'amazon.sa', 'amazon.eg', 'amazon.com.tr', 'amazon.com.mx', 'amazon.com.br',
  'walmart.com', 'walmart.ca', 'target.com', 'ebay.com', 'ebay.co.uk', 'ebay.de', 'ebay.fr', 'ebay.it', 'ebay.es', 'ebay.ca', 'ebay.com.au',
  'etsy.com', 'costco.com', 'costco.ca', 'aliexpress.com', 'temu.com',
  'shopee.sg', 'shopee.com.my', 'shopee.co.th', 'shopee.co.id', 'shopee.ph', 'shopee.vn',
  'lazada.sg', 'lazada.com.my', 'lazada.co.th', 'lazada.co.id', 'lazada.com.ph', 'lazada.vn',
  'coupang.com', 'naver.com', 'rakuten.co.jp', 'bol.com', 'allegro.pl', 'noon.com',
  'jumia.com.eg', 'jumia.dz', 'jumia.ma', 'ouedkniss.com', 'trendyol.com', 'hepsiburada.com',
  'alza.cz', 'alza.sk', 'alza.hu', 'emag.ro', 'emag.hu', 'emag.bg', 'skroutz.gr', 'galaxus.ch',
  'rozetka.com.ua', 'ozon.ru', 'wildberries.ru', 'market.yandex.ru', 'mimovrste.com',
  'pigu.lt', '220.lv', 'kaup24.ee', 'ananas.rs', 'ananas.mk', 'kuantokusta.pt', 'olx.ba',
  'mercadolibre.com.mx', 'mercadolivre.com.br', 'tokopedia.com', 'tiki.vn', 'blibli.com',
  'grove.co', 'thrivemarket.com', 'iherb.com', 'vitacost.com', 'faire.com', 'ewg.org', 'instacart.com', 'kroger.com', 'walgreens.com', 'cvs.com',
  'idealo.de', 'idealo.co.uk', 'idealo.fr', 'idealo.it', 'idealo.es', 'pricerunner.com', 'pricerunner.se', 'pricerunner.dk', 'ceneo.pl',
  'epa.gov', 'usda.gov', 'uspto.gov', 'uspto.report', 'trademarkia.com', 'importyeti.com',
  'govtribe.com', 'buyboard.com', 'wbparts.com', 'highergov.com', 'sam.gov', 'usaspending.gov', 'abilityone.gov',
  'dnb.com', 'buzzfile.com', 'opencorporates.com', 'zoominfo.com', 'crunchbase.com', 'bloomberg.com',
  'thomasnet.com', 'kompass.com', 'manta.com', 'yellowpages.com', 'pitchbook.com',
  'prnewswire.com', 'businesswire.com', 'globenewswire.com', 'accesswire.com',
  'linkedin.com', 'facebook.com', 'instagram.com', 'tiktok.com', 'youtube.com', 'reddit.com', 'pinterest.com', 'x.com', 'twitter.com',
  'nytimes.com', 'wirecutter.com', 'thespruce.com', 'goodhousekeeping.com', 'consumerreports.org',
  'forbes.com', 'wikipedia.org', 'britannica.com', 'merriam-webster.com', 'cambridge.org', 'dictionary.com', 'yelp.com', 'trustpilot.com', 'bbb.org',
  'google.com', 'go.com', 'yahoo.com', 'yahoo.co.jp', 'jauce.com', 'wish.com', 'imdb.com', 'wellsfargo.com', 'whatsinproducts.com', 'ddsdiscounts.com',
  'alibaba.com', 'made-in-china.com', 'globalsources.com', 'lancco.com', 'startupworld.com',
  'heureka.sk', 'heureka.cz', 'wasmiddelaanbieding.nl', 'blackfriday.com', 'bigcenters.rs',
  'gmail.com', 'googlemail.com', 'hotmail.com', 'outlook.com', 'live.com', 'icloud.com', 'aol.com', 'protonmail.com', 'proton.me', 'me.com', 'msn.com',
];

export function isNonBrandDirectoryHost(host: string): boolean {
  const clean = host.toLowerCase().replace(/^www\./, '');
  if (!clean.includes('.')) return true;
  return (
    NON_BRAND_HOST_SUFFIXES.some((s) => clean === s || clean.endsWith(`.${s}`)) ||
    /\.(gov|edu|mil)(?:\.[a-z]{2})?$/i.test(clean)
  );
}

export function normalizeDomain(raw: string | null | undefined): string {
  const value = String(raw || '').trim();
  if (!value) return '';
  try {
    const withProto = /^https?:\/\//i.test(value) ? value : `https://${value}`;
    const u = new URL(withProto);
    let host = u.hostname.toLowerCase();
    if (host.startsWith('www.')) host = host.slice(4);
    const parts = host.split('.');
    if (parts.length >= 3 && /^(?:shop|store|us|uk|eu|ca|m)$/.test(parts[0])) {
      host = parts.slice(1).join('.');
    }
    if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.(?:[a-z]{2,15}|xn--[a-z0-9-]{2,24})$/.test(host)) return '';
    return host;
  } catch {
    return '';
  }
}

export function normalizeCompanyName(raw: string | null | undefined): string {
  const base = String(raw || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[®™©‡]/g, ' ');
  // Strip Latin diacritics (Grüne -> grune, Çamaşır -> camasir) while preserving CJK/KR/AR/Cyrillic/TH scripts
  const folded = base
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC');
  return folded
    .replace(/\b(llc|l\.l\.c\.|inc|inc\.|incorporated|corp|corporation|co\.?|ltd|limited|lp|l\.p\.|gmbh|pty|plc|brands?|holdings?|group|enterprises?|products?|international|usa|us)\b/g, ' ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Reject generic multilingual product terms, CTA phrases, and non-brand category labels that leak
 * from search snippets, retail breadcrumbs, or descriptive trademarks (e.g. "Viên giặt xả", "تسوق وكبسولات غسيل", "Buy Dish").
 */
export function isGarbageOrGenericBrandName(raw: string): { isGarbage: boolean; reason: string } {
  const clean = cleanCanonicalBrandName(raw);
  if (!clean || clean.length < 2) {
    return { isGarbage: true, reason: '品牌名为空或过短' };
  }
  if (/^\d[\d\s.,%-]*$/.test(clean)) {
    return { isGarbage: true, reason: `纯数字非品牌名 (${clean})` };
  }
  if (/^(?:buy|shop|order|get|best|top|cheap|free|online|compare|review|reviews)\s+[a-z0-9\s]{2,28}$/i.test(clean)) {
    return { isGarbage: true, reason: `通用导购/CTA短语非真实品牌 (${clean})` };
  }
  if (
    /^(?:vi[eê]n\s*gi[aặ]t(?:\s*x[aả])?|n[uư][oớ]c\s*gi[aặ]t(?:\s*x[aả])?|b[oộ]t\s*gi[aặ]t|تسوق(?:\s+و?كبسولات)?(?:\s+غسيل)?|كبسولات\s*غسيل|مسحوق\s*غسيل|منظف\s*غسيل|캡슐\s*세제|세탁\s*캡슐|洗濯\s*ボール|ジェル\s*ボール|洗衣凝珠|洗碗块|留香珠|洗衣片)$/i.test(
      clean,
    )
  ) {
    return { isGarbage: true, reason: `多语种通用产品词非品牌实体 (${clean})` };
  }

  const genericPhraseTokens = new Set([
    'laundry', 'detergent', 'pods', 'pod', 'pacs', 'pac', 'sheets', 'sheet', 'tablets', 'tablet',
    'capsules', 'capsule', 'scent', 'booster', 'boosters', 'beads', 'washing', 'wash', 'dish',
    'dishwasher', 'dishwashing', 'cleaner', 'cleaning', 'soap', 'home', 'care', 'eco', 'natural',
    'organic', 'pro', 'plus', 'ultra', 'max', 'pack', 'packs', 'bundle', 'kit', 'refill', 'buy',
    'shop', 'best', 'top', 'all', 'in', 'one', 'for', 'the', 'and', 'with', 'free', 'fresh', 'clean',
    'pure', 'liquid', 'powder', 'strips', 'concentrated',
  ]);
  const latinWords = clean
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (latinWords.length >= 2 && latinWords.every((w) => genericPhraseTokens.has(w) || /^\d+$/.test(w))) {
    // Allow explicit well-known brand names that literally match "The Laundry Pods" only if domain verified elsewhere;
    // reject clearly descriptive multi-word phrases like "LAUNDRY DETERGENT SHEETS PRO" or "Buy Dish"
    const normCompact = latinWords.join(' ');
    if (normCompact !== 'the laundry pods') {
      return { isGarbage: true, reason: `纯通用产品描述词非独立品牌名 (${clean})` };
    }
  }

  return { isGarbage: false, reason: '' };
}

/** Clean raw registry/title symbols (e.g. EPA "‡PurposeBuilt Brands" -> "PurposeBuilt Brands"). */
export function cleanCanonicalBrandName(raw: string): string {
  return String(raw || '')
    .replace(/^[\s‡†*•·®™©\-–—]+/, '')
    .replace(/[\s‡†*•·®™©]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Produce a clean human-facing consumer brand name for outreach emails & LinkedIn notes
 * (strips legal suffixes like LLC/Inc./PBC and resolves holding names like "Cot'n Wash Inc." + dropps.com -> "Dropps").
 */
export function cleanDisplayBrandName(canonicalName: string, domain?: string | null): string {
  const base = cleanCanonicalBrandName(canonicalName);
  const cleaned = base
    .replace(/(?:[,.\-\s]+\b(?:llc[- ]?bst|inc|incorporated|llc|l\.l\.c\.|ltd|limited|corp|corporation|pbc|plc|gmbh|lp|l\.p\.|llp|co\.?|company|us|usa)\b\.?)+$/gi, '')
    .replace(/\s+US$/i, '')
    .replace(/[,\s]+$/, '')
    .trim();

  const normClean = cleaned.toLowerCase().replace(/[^a-z0-9]/g, '');
  const normDom = normalizeDomain(domain);
  const domainStem = normDom.split('.')[0]?.replace(/[^a-z0-9]/g, '') || '';

  // Known consumer brand display overrides when legal holding name differs from storefront brand
  const CONSUMER_NAME_BY_DOMAIN: Record<string, string> = {
    'dropps.com': 'Dropps',
    'biokleenhome.com': 'Biokleen',
    'charliesoap.com': "Charlie's Soap",
    'freshwaveworks.com': 'Fresh Wave',
    'boulderclean.com': 'Boulder Clean',
    'indigowild.com': 'Indigo Wild',
    'heritageparklaundry.com': 'Heritage Park',
    'friendlyorganic.com': 'Friendly Organic',
  };
  if (normDom && CONSUMER_NAME_BY_DOMAIN[normDom]) {
    return CONSUMER_NAME_BY_DOMAIN[normDom];
  }

  // If legal name has zero overlap with clean domain stem (e.g. "Cot'n Wash" vs "dropps"), prefer capitalized domain stem
  if (
    domainStem &&
    domainStem.length >= 4 &&
    domainStem.length <= 16 &&
    normClean &&
    !normClean.includes(domainStem) &&
    !domainStem.includes(normClean) &&
    /\b(inc|llc|ltd|corp|pbc|lp|holdings|industries|enterprises|products)\b/i.test(base)
  ) {
    return domainStem.charAt(0).toUpperCase() + domainStem.slice(1);
  }

  return cleaned || base;
}

/** Infer ISO-2 market country strictly from a country-specific domain ccTLD (returns null for generic .com/.co/.io). */
export function inferCountryFromCcTld(domain?: string | null): string | null {
  const dom = normalizeDomain(domain);
  if (!dom) return null;
  if (/\.com\.au$|\.au$/i.test(dom)) return 'AU';
  if (/\.co\.nz$|\.nz$/i.test(dom)) return 'NZ';
  if (/\.co\.uk$|\.uk$/i.test(dom)) return 'UK';
  if (/\.de$/i.test(dom)) return 'DE';
  if (/\.fr$/i.test(dom)) return 'FR';
  if (/\.it$/i.test(dom)) return 'IT';
  if (/\.es$/i.test(dom)) return 'ES';
  if (/\.nl$/i.test(dom)) return 'NL';
  if (/\.be$/i.test(dom)) return 'BE';
  if (/\.at$/i.test(dom)) return 'AT';
  if (/\.ch$/i.test(dom)) return 'CH';
  if (/\.ie$/i.test(dom)) return 'IE';
  if (/\.lu$/i.test(dom)) return 'LU';
  if (/\.mc$/i.test(dom)) return 'MC';
  if (/\.li$/i.test(dom)) return 'LI';
  if (/\.pt$/i.test(dom)) return 'PT';
  if (/\.com\.mt$|\.mt$/i.test(dom)) return 'MT';
  if (/\.sm$/i.test(dom)) return 'SM';
  if (/\.ad$/i.test(dom)) return 'AD';
  if (/\.va$/i.test(dom)) return 'VA';
  if (/\.pl$/i.test(dom)) return 'PL';
  if (/\.se$/i.test(dom)) return 'SE';
  if (/\.no$/i.test(dom)) return 'NO';
  if (/\.dk$/i.test(dom)) return 'DK';
  if (/\.fi$/i.test(dom)) return 'FI';
  if (/\.is$/i.test(dom)) return 'IS';
  if (/\.ee$/i.test(dom)) return 'EE';
  if (/\.lv$/i.test(dom)) return 'LV';
  if (/\.lt$/i.test(dom)) return 'LT';
  if (/\.gr$/i.test(dom)) return 'GR';
  if (/\.com\.cy$|\.cy$/i.test(dom)) return 'CY';
  if (/\.cz$/i.test(dom)) return 'CZ';
  if (/\.sk$/i.test(dom)) return 'SK';
  if (/\.hu$/i.test(dom)) return 'HU';
  if (/\.ro$/i.test(dom)) return 'RO';
  if (/\.bg$/i.test(dom)) return 'BG';
  if (/\.hr$/i.test(dom)) return 'HR';
  if (/\.si$/i.test(dom)) return 'SI';
  if (/\.rs$/i.test(dom)) return 'RS';
  if (/\.ba$/i.test(dom)) return 'BA';
  if (/\.me$/i.test(dom)) return 'ME';
  if (/\.mk$/i.test(dom)) return 'MK';
  if (/\.al$/i.test(dom)) return 'AL';
  if (/\.com\.ua$|\.ua$/i.test(dom)) return 'UA';
  if (/\.md$/i.test(dom)) return 'MD';
  if (/\.by$/i.test(dom)) return 'BY';
  if (/\.ru$/i.test(dom)) return 'RU';
  if (/\.ca$/i.test(dom)) return 'CA';
  if (/\.co\.jp$|\.jp$/i.test(dom)) return 'JP';
  if (/\.co\.kr$|\.kr$/i.test(dom)) return 'KR';
  if (/\.com\.sg$|\.sg$/i.test(dom)) return 'SG';
  if (/\.com\.my$|\.my$/i.test(dom)) return 'MY';
  if (/\.co\.th$|\.th$/i.test(dom)) return 'TH';
  if (/\.co\.id$|\.id$/i.test(dom)) return 'ID';
  if (/\.com\.ph$|\.ph$/i.test(dom)) return 'PH';
  if (/\.com\.vn$|\.vn$/i.test(dom)) return 'VN';
  if (/\.ae$/i.test(dom)) return 'AE';
  if (/\.com\.sa$|\.sa$/i.test(dom)) return 'SA';
  if (/\.com\.eg$|\.eg$/i.test(dom)) return 'EG';
  if (/\.dz$/i.test(dom)) return 'DZ';
  if (/\.ma$/i.test(dom)) return 'MA';
  if (/\.com\.tr$|\.tr$/i.test(dom)) return 'TR';
  if (/\.com\.mx$|\.mx$/i.test(dom)) return 'MX';
  if (/\.com\.br$|\.br$/i.test(dom)) return 'BR';
  if (/\.eu$/i.test(dom)) return 'DE';
  return null;
}

/** Infer primary target market country (ISO-2) from domain ccTLD, storefront currency, or HQ address. */
export function inferMarketCountry(domain?: string | null, currency?: string | null, hqAddress?: string | null): string {
  const fromCcTld = inferCountryFromCcTld(domain);
  if (fromCcTld) return fromCcTld;

  const cur = String(currency || '').toUpperCase().trim();
  const curMap: Record<string, string> = {
    AUD: 'AU', NZD: 'NZ', GBP: 'UK', CAD: 'CA', JPY: 'JP', KRW: 'KR',
    SGD: 'SG', MYR: 'MY', THB: 'TH', IDR: 'ID', PHP: 'PH', VND: 'VN', AED: 'AE',
    SAR: 'SA', EGP: 'EG', DZD: 'DZ', MAD: 'MA', TRY: 'TR', MXN: 'MX', BRL: 'BR',
    PLN: 'PL', SEK: 'SE', CHF: 'CH', NOK: 'NO', DKK: 'DK', ISK: 'IS',
    CZK: 'CZ', HUF: 'HU', RON: 'RO', BGN: 'BG', RSD: 'RS', BAM: 'BA',
    MKD: 'MK', ALL: 'AL', UAH: 'UA', MDL: 'MD', BYN: 'BY', RUB: 'RU',
  };
  if (curMap[cur]) return curMap[cur];

  const addr = String(hqAddress || '').toUpperCase();
  if (/\b(GERMANY|DEUTSCHLAND|BERLIN|MUNICH|MÜNCHEN|HAMBURG|FRANKFURT)\b/.test(addr)) return 'DE';
  if (/\b(FRANCE|PARIS|LYON|MARSEILLE)\b/.test(addr)) return 'FR';
  if (/\b(ITALY|ITALIA|MILANO|MILAN|ROMA|ROME)\b/.test(addr)) return 'IT';
  if (/\b(SPAIN|ESPAÑA|MADRID|BARCELONA)\b/.test(addr)) return 'ES';
  if (/\b(PORTUGAL|LISBON|LISBOA|PORTO)\b/.test(addr)) return 'PT';
  if (/\b(NETHERLANDS|HOLLAND|AMSTERDAM|ROTTERDAM)\b/.test(addr)) return 'NL';
  if (/\b(BELGIUM|BELGIQUE|BELGIË|BRUSSELS|BRUXELLES|ANTWERP)\b/.test(addr)) return 'BE';
  if (/\b(AUSTRIA|ÖSTERREICH|VIENNA|WIEN|GRAZ)\b/.test(addr)) return 'AT';
  if (/\b(SWITZERLAND|SCHWEIZ|SUISSE|ZURICH|ZÜRICH|GENEVA|BASEL)\b/.test(addr)) return 'CH';
  if (/\b(IRELAND|DUBLIN|CORK)\b/.test(addr)) return 'IE';
  if (/\b(LUXEMBOURG)\b/.test(addr)) return 'LU';
  if (/\b(MONACO|MONTE CARLO)\b/.test(addr)) return 'MC';
  if (/\b(LIECHTENSTEIN|VADUZ)\b/.test(addr)) return 'LI';
  if (/\b(MALTA|VALLETTA|SLIEMA)\b/.test(addr)) return 'MT';
  if (/\b(SAN MARINO)\b/.test(addr)) return 'SM';
  if (/\b(ANDORRA)\b/.test(addr)) return 'AD';
  if (/\b(VATICAN)\b/.test(addr)) return 'VA';
  if (/\b(POLAND|POLSKA|WARSAW|WARSZAWA|KRAKOW)\b/.test(addr)) return 'PL';
  if (/\b(SWEDEN|SVERIGE|STOCKHOLM|GOTHENBURG)\b/.test(addr)) return 'SE';
  if (/\b(NORWAY|NORGE|OSLO|BERGEN)\b/.test(addr)) return 'NO';
  if (/\b(DENMARK|DANMARK|COPENHAGEN|KØBENHAVN)\b/.test(addr)) return 'DK';
  if (/\b(FINLAND|SUOMI|HELSINKI)\b/.test(addr)) return 'FI';
  if (/\b(ICELAND|ÍSLAND|REYKJAVIK|REYKJAVÍK)\b/.test(addr)) return 'IS';
  if (/\b(ESTONIA|EESTI|TALLINN)\b/.test(addr)) return 'EE';
  if (/\b(LATVIA|LATVIJA|RIGA|RĪGA)\b/.test(addr)) return 'LV';
  if (/\b(LITHUANIA|LIETUVA|VILNIUS|KAUNAS)\b/.test(addr)) return 'LT';
  if (/\b(GREECE|ATHENS|THESSALONIKI)\b/.test(addr) || /ΕΛΛΑΔΑ|ΑΘΗΝΑ/.test(addr)) return 'GR';
  if (/\b(CYPRUS|NICOSIA|LIMASSOL)\b/.test(addr)) return 'CY';
  if (/\b(CZECHIA|CZECH REPUBLIC|PRAGUE|PRAHA|BRNO)\b/.test(addr)) return 'CZ';
  if (/\b(SLOVAKIA|SLOVENSKO|BRATISLAVA)\b/.test(addr)) return 'SK';
  if (/\b(HUNGARY|MAGYARORSZÁG|BUDAPEST)\b/.test(addr)) return 'HU';
  if (/\b(ROMANIA|ROMÂNIA|BUCHAREST|BUCUREȘTI|CLUJ)\b/.test(addr)) return 'RO';
  if (/\b(BULGARIA|SOFIA|PLOVDIV)\b/.test(addr) || /БЪЛГАРИЯ|СОФИЯ/.test(addr)) return 'BG';
  if (/\b(CROATIA|HRVATSKA|ZAGREB|SPLIT)\b/.test(addr)) return 'HR';
  if (/\b(SLOVENIA|SLOVENIJA|LJUBLJANA)\b/.test(addr)) return 'SI';
  if (/\b(SERBIA|SRBIJA|BELGRADE|BEOGRAD)\b/.test(addr)) return 'RS';
  if (/\b(BOSNIA|SARAJEVO)\b/.test(addr)) return 'BA';
  if (/\b(MONTENEGRO|PODGORICA)\b/.test(addr)) return 'ME';
  if (/\b(NORTH MACEDONIA|MACEDONIA|SKOPJE)\b/.test(addr)) return 'MK';
  if (/\b(ALBANIA|SHQIPËRI|TIRANA)\b/.test(addr)) return 'AL';
  if (/\b(UKRAINE|KYIV|KIEV|LVIV|ODESA)\b/.test(addr) || /УКРАЇНА|КИЇВ/.test(addr)) return 'UA';
  if (/\b(MOLDOVA|CHISINAU|CHIȘINĂU)\b/.test(addr)) return 'MD';
  if (/\b(BELARUS|MINSK)\b/.test(addr) || /БЕЛАРУСЬ|МИНСК/.test(addr)) return 'BY';
  if (/\b(RUSSIA|MOSCOW|SAINT PETERSBURG)\b/.test(addr) || /РОССИЯ|МОСКВА|САНКТ-ПЕТЕРБУРГ/.test(addr)) return 'RU';
  if (/\b(JAPAN|TOKYO|OSAKA)\b/.test(addr) || /日本|東京|大阪/.test(addr)) return 'JP';
  if (/\b(SOUTH KOREA|KOREA|SEOUL)\b/.test(addr) || /서울|대한민국/.test(addr)) return 'KR';
  if (/\b(SINGAPORE)\b/.test(addr)) return 'SG';
  if (/\b(MALAYSIA|KUALA LUMPUR)\b/.test(addr)) return 'MY';
  if (/\b(THAILAND|BANGKOK)\b/.test(addr)) return 'TH';
  if (/\b(INDONESIA|JAKARTA)\b/.test(addr)) return 'ID';
  if (/\b(PHILIPPINES|MANILA|MAKATI|CEBU|QUEZON CITY)\b/.test(addr)) return 'PH';
  if (/\b(VIETNAM|HO CHI MINH|HANOI)\b/.test(addr)) return 'VN';
  if (/\b(UNITED ARAB EMIRATES|UAE|DUBAI|ABU DHABI)\b/.test(addr)) return 'AE';
  if (/\b(SAUDI ARABIA|RIYADH|JEDDAH)\b/.test(addr)) return 'SA';
  if (/\b(EGYPT|CAIRO|ALEXANDRIA|GIZA)\b/.test(addr)) return 'EG';
  if (/\b(ALGERIA|ALGÉRIE|ALGIERS|ALGER|ORAN)\b/.test(addr)) return 'DZ';
  if (/\b(MOROCCO|MAROC|CASABLANCA|RABAT|MARRAKECH|TANGIER)\b/.test(addr)) return 'MA';
  if (/\b(TURKEY|TÜRKİYE|TURKIYE|ISTANBUL|İSTANBUL|ANKARA|IZMIR|İZMİR)\b/.test(addr)) return 'TR';
  if (/\b(MEXICO|MÉXICO|CIUDAD DE MÉXICO|MONTERREY)\b/.test(addr)) return 'MX';
  if (/\b(BRAZIL|BRASIL|SÃO PAULO|RIO DE JANEIRO)\b/.test(addr)) return 'BR';
  if (/\b(AUSTRALIA|NSW|VIC|QLD|SYDNEY|MELBOURNE)\b/.test(addr)) return 'AU';
  if (/\b(NEW ZEALAND|AUCKLAND)\b/.test(addr)) return 'NZ';
  if (/\b(UNITED KINGDOM|LONDON|ENGLAND|MANCHESTER)\b/.test(addr)) return 'UK';
  if (/\b(CANADA|ONTARIO|BRITISH COLUMBIA|QUEBEC|ALBERTA|TORONTO|VANCOUVER)\b/.test(addr)) return 'CA';
  if (cur === 'EUR') return 'DE';

  return 'US';
}

export type LocalOriginStatus =
  | 'VERIFIED_LOCAL'
  | 'REGIONAL_BRAND'
  | 'CROSS_BORDER_WHITE_LABEL'
  | 'UNKNOWN';

/**
 * Distinguish genuine local consumer brands / regional private labels from random
 * cross-border Amazon-only white-label seller handles (e.g. "XKYZPRO", "QWEHOME").
 */
export function assessLocalBrandOrigin(input: {
  brandName: string;
  targetCountry: string;
  domain?: string | null;
  storefrontVerified?: boolean;
  inferredCountry?: string | null;
  channelSources?: string[];
  snippetText?: string;
}): LocalOriginStatus {
  const target = (input.targetCountry || 'US').toUpperCase();
  const cleanName = String(input.brandName || '').trim();
  const dom = normalizeDomain(input.domain);
  const inferred = (input.inferredCountry || (dom ? inferMarketCountry(dom) : '')).toUpperCase();
  const channels = input.channelSources || [];

  // Detect obvious random Amazon white-label seller handles (no vowels, all-caps gibberish, random alnum)
  const compact = cleanName.replace(/[^a-zA-Z0-9]/g, '');
  const looksGibberishSeller =
    !dom &&
    /^[A-Z]{5,12}$/.test(compact) &&
    !/[AEIOU]{1}/i.test(compact.slice(1, -1));
  if (looksGibberishSeller) return 'CROSS_BORDER_WHITE_LABEL';

  const ccTld = dom ? inferCountryFromCcTld(dom) : null;
  // Strong local proof: ccTLD / currency / address matches target country OR verified brand storefront (never if ccTLD belongs to another country)
  if (dom && inferred === target && (input.storefrontVerified || channels.includes('LOCAL_RETAIL') || !dom.endsWith('.com'))) {
    return 'VERIFIED_LOCAL';
  }
  if (dom && input.storefrontVerified && (inferred === target || (target === 'US' && !ccTld))) {
    return 'VERIFIED_LOCAL';
  }
  if (channels.includes('LOCAL_RETAIL') && dom && (!ccTld || ccTld === target)) {
    return 'VERIFIED_LOCAL';
  }

  // Regional match (e.g., European brand selling across Europe, NA, SEA/ANZ, or MENA/North Africa/Turkey)
  const euSet = new Set([
    'UK', 'DE', 'FR', 'IT', 'ES', 'PT', 'NL', 'BE', 'AT', 'CH', 'IE', 'LU', 'MC', 'LI',
    'SE', 'NO', 'DK', 'FI', 'IS', 'EE', 'LV', 'LT', 'GR', 'CY', 'MT', 'SM', 'AD', 'VA',
    'PL', 'CZ', 'SK', 'HU', 'RO', 'BG', 'HR', 'SI', 'RS', 'BA', 'ME', 'MK', 'AL',
    'UA', 'MD', 'BY',
  ]);
  const naSet = new Set(['US', 'CA']);
  const seaSet = new Set(['SG', 'MY', 'TH', 'ID', 'PH', 'VN', 'AU', 'NZ']);
  const menaSet = new Set(['EG', 'DZ', 'MA', 'TR', 'AE', 'SA']);
  if (
    dom &&
    ((euSet.has(target) && euSet.has(inferred)) ||
      (naSet.has(target) && naSet.has(inferred)) ||
      (seaSet.has(target) && seaSet.has(inferred)) ||
      (menaSet.has(target) && menaSet.has(inferred)))
  ) {
    return 'REGIONAL_BRAND';
  }

  // No standalone brand website at all and only appeared on Amazon marketplace -> likely cross-border reseller/white-label
  if (!dom && channels.length > 0 && channels.every((c) => c === 'AMAZON')) {
    return 'CROSS_BORDER_WHITE_LABEL';
  }

  return dom ? 'REGIONAL_BRAND' : 'UNKNOWN';
}

export interface EmailClassification {
  accepted: boolean;
  blocked: boolean;
  role: SeniorityRole;
  deliverability: 'UNCHECKED' | 'CS_BLOCKED';
  label: string;
  isGenericInbox: boolean;
}

const THIRD_PARTY_OR_SAAS_EMAIL_DOMAINS = new Set([
  'giftnote.com', 'gorgias.com', 'zendesk.com', 'klaviyo.com', 'shopify.com',
  'attentivemobile.com', 'postscript.io', 'rechargeapps.com', 'yotpo.com',
  'okendo.io', 'judge.me', 'stamped.io', 'loox.io', 'loopreturns.com',
  'aftership.com', 'shipbob.com', 'shipstation.com', 'sentry.io', 'wixpress.com',
  'squarespace.com', 'mailchimp.com', 'hubspot.com', 'intercom.io', 'freshdesk.com',
  'helpscout.net', 'kustomerapp.com', 'smile.io', 'privy.com', 'omnisend.com',
]);

const FREE_WEBMAIL_DOMAINS = new Set([
  'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'icloud.com', 'aol.com', 'protonmail.com', 'me.com',
]);

const PLACEHOLDER_EMAIL_LOCAL_RE =
  /^(?:first|last|first[._-]last|last[._-]first|firstname|lastname|fname|lname|flast|f[._-]last|firstl|first[._-]l|yourname|your[._-]name|fullname|full[._-]name|name|username|user|email|example|sample|test|demo|john[._-]doe|jane[._-]doe|jdoe|janedoe|johndoe|xxx|placeholder|emailaddress|myemail|someone)$/;

const GENERIC_NON_PERSON_LOCAL_RE =
  /^(?:info|hello|contact|contactus|contact-us|concierge|press|media|pr|publicrelations|team|hi|hey|office|admin|general|inquiries|inquiry|questions|ask|chat|feedback|socialfeedback|social|marketing|events|careers|jobs|hr|recruiting|affiliate|affiliates|influencer|influencers|ambassador|ambassadors|creators?|community|store|shop|mail|email|news|newsletter|family|smiles|thegoat|goat|laundryguru|guru|clean|cleaning|customer|customers|customercare|support|help|helpdesk|care|service|services|center|desk|policy|privacy|legal|billing|order|orders|sales|support-team|help-desk|hello-there|welcome|connect|reachout|sayhi|sayhello|talk|speak|webmaster|hostmaster|devops|tech|it|finance|accounting|invoice|invoices|shipping|warehouse|returns|warranty|quality|sustainability|impact|giving|donations|charity|editorial|blog|content|design|studio|creative|brand|digital|ecom|ecommerce|online|orderstatus|members?|membership|vip|club|rewards|loyalty|nyc|la|sf|chicago|vancouver|toronto|calgary|edmonton|ottawa|montreal|london|manchester|sydney|melbourne|brisbane|perth|auckland|austin|miami|seattle|boston|dallas|houston|denver|portland|atlanta|brooklyn|paris|berlin|munich|hamburg|stockholm|oslo|copenhagen|amsterdam|dublin|singapore|dubai|tokyo|seoul)$/;

export function isHardGenericEmailLocal(email: string): boolean {
  const local = String(email || '').trim().toLowerCase().split('@')[0] || '';
  return GENERIC_NON_PERSON_LOCAL_RE.test(local);
}

/** Check whether an email's local part matches a real multi-word executive's name (e.g. `ian@` for `Ian Blair`). */
export function doesEmailMatchNamedPerson(email: string, fullName: string): boolean {
  const local = String(email || '').trim().toLowerCase().split('@')[0] || '';
  if (!local || GENERIC_NON_PERSON_LOCAL_RE.test(local) || PLACEHOLDER_EMAIL_LOCAL_RE.test(local)) return false;
  const cleanName = String(fullName || '').trim();
  if (
    !cleanName ||
    /^(decision maker|business contact|wholesale|storefront|executive contact|operations|named corporate|general storefront|founder inbox)/i.test(
      cleanName,
    )
  ) {
    return false;
  }
  const tokens = cleanName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  if (tokens.length < 2) return false;
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  const compactLocal = local.replace(/[^a-z]/g, '');
  return (
    compactLocal === first ||
    compactLocal === last ||
    compactLocal === `${first}${last}` ||
    compactLocal === `${first[0]}${last}` ||
    compactLocal === `${first}${last[0]}`
  );
}

/**
 * Unified email classification & domain ownership guard shared across Storefront, Off-Site PR, and Waterfall.
 * Rejects third-party widget/plugin emails (e.g. recipient@giftnote.com), blocks email-format placeholders
 * (e.g. first@dirtylabs.com), and prevents generic/city/mascot inboxes (mail@, family@, calgary@, thegoat@)
 * from masquerading as named decision-maker executives.
 */
export function classifyEmailAddress(
  rawEmail: string,
  brandDomain?: string | null,
  allowedExtraDomains: string[] = [],
): EmailClassification {
  const email = String(rawEmail || '').trim().toLowerCase();
  const atIdx = email.indexOf('@');
  if (atIdx <= 0 || atIdx === email.length - 1) {
    return { accepted: false, blocked: true, role: 'OTHER_IRRELEVANT', deliverability: 'CS_BLOCKED', label: 'Invalid Email', isGenericInbox: true };
  }

  const local = email.slice(0, atIdx);
  const emailDomain = normalizeDomain(email.slice(atIdx + 1));
  if (!emailDomain || THIRD_PARTY_OR_SAAS_EMAIL_DOMAINS.has(emailDomain)) {
    return { accepted: false, blocked: true, role: 'OTHER_IRRELEVANT', deliverability: 'CS_BLOCKED', label: 'Third-Party SaaS Email (Dropped)', isGenericInbox: true };
  }

  if (PLACEHOLDER_EMAIL_LOCAL_RE.test(local)) {
    return { accepted: false, blocked: true, role: 'OTHER_IRRELEVANT', deliverability: 'CS_BLOCKED', label: 'Placeholder Format Email (Dropped)', isGenericInbox: true };
  }

  const normBrandDom = normalizeDomain(brandDomain);
  const brandStem = normBrandDom ? normBrandDom.split('.')[0].replace(/[^a-z0-9]/g, '') : '';
  const allowedSet = new Set([normBrandDom, ...allowedExtraDomains.map((d) => normalizeDomain(d))].filter(Boolean));

  if (normBrandDom) {
    const domainMatchesBrand =
      allowedSet.has(emailDomain) ||
      [...allowedSet].some((d) => emailDomain.endsWith(`.${d}`) || d.endsWith(`.${emailDomain}`));
    const isBrandWebmail =
      FREE_WEBMAIL_DOMAINS.has(emailDomain) &&
      brandStem.length >= 4 &&
      local.replace(/[^a-z0-9]/g, '').includes(brandStem);

    if (!domainMatchesBrand && !isBrandWebmail) {
      return {
        accepted: false,
        blocked: true,
        role: 'OTHER_IRRELEVANT',
        deliverability: 'CS_BLOCKED',
        label: 'Off-Domain Email (Dropped)',
        isGenericInbox: true,
      };
    }
  }

  if (
    /^(support|help|helpdesk|care|customercare|cs|service|customerservice|returns|orders|order|billing|accounts?payable|ar|ap|noreply|no-reply|donotreply|privacy|legal|dmca|compliance|accessibility|ada|security|abuse|postmaster|mailer-daemon|unsubscribe|recipient|newsletter|notifications?|kontakt|kundenservice|datenschutz|sav)$/.test(
      local,
    ) ||
    /(?:^|[-_.])(support|helpdesk|customercare|customerservice|noreply|no-reply|donotreply|privacy|dmca|unsubscribe|mailer-daemon|postmaster|kundenservice|datenschutz)(?:$|[-_.])/.test(
      local,
    ) ||
    /^(?:customer|client|order|orders|member|guest|shipping|return|returns|billing|legal|compliance|privacy)[-_.]?(?:support|help|care|service|desk|center|policy|notice|team|inquiries)$/.test(
      local,
    )
  ) {
    return {
      accepted: true,
      blocked: true,
      role: 'GENERIC_FALLBACK',
      deliverability: 'CS_BLOCKED',
      label: 'Customer Support / System (Blocked)',
      isGenericInbox: true,
    };
  }

  if (/^(wholesale|wholesale[-_.]?(?:inquiries|sales|team)?|b2b|b2b[-_.]?sales|partners|partnerships|partnership|stockists?|retail|retailers?|sales|business|buyers?|trade|distributors?|export|import)$/.test(local)) {
    return {
      accepted: true,
      blocked: false,
      role: 'WHOLESALE_CHANNEL',
      deliverability: 'UNCHECKED',
      label: 'Wholesale / Retail Partnerships',
      isGenericInbox: true,
    };
  }

  if (/^(ops|operations|supply|supplychain|sourcing|procurement|purchasing|product|manufacturing|packaging|vendor|vendors|suppliers?)$/.test(local)) {
    return {
      accepted: true,
      blocked: false,
      role: 'OPS_SUPPLY_CHAIN',
      deliverability: 'UNCHECKED',
      label: 'Operations / Sourcing',
      isGenericInbox: true,
    };
  }

  if (/^(founder|founders|ceo|coo|president|owner)$/.test(local)) {
    return {
      accepted: true,
      blocked: false,
      role: 'FOUNDER',
      deliverability: 'UNCHECKED',
      label: 'Founder / Executive Inbox',
      isGenericInbox: true,
    };
  }

  if (
    GENERIC_NON_PERSON_LOCAL_RE.test(local) ||
    FREE_WEBMAIL_DOMAINS.has(emailDomain) ||
    (brandStem.length >= 4 && local.replace(/[^a-z0-9]/g, '') === brandStem)
  ) {
    return {
      accepted: true,
      blocked: false,
      role: 'GENERIC_FALLBACK',
      deliverability: 'UNCHECKED',
      label: 'General Storefront Inbox',
      isGenericInbox: true,
    };
  }

  // Strictly require two-part personal structure (e.g. jane.doe@, j.doe@, sarah_smith@) before assuming a personal corporate contact.
  // Unknown single-word prefixes (e.g. smiles@, family@, thegoat@, calgary@) default to GENERIC_FALLBACK until paired with a real named executive.
  const twoPartMatch = local.match(/^([a-z]{1,15})[._-]([a-z]{2,18})$/);
  const looksStructuredPersonal = Boolean(
    twoPartMatch &&
      !GENERIC_NON_PERSON_LOCAL_RE.test(twoPartMatch[1]) &&
      !GENERIC_NON_PERSON_LOCAL_RE.test(twoPartMatch[2]) &&
      !PLACEHOLDER_EMAIL_LOCAL_RE.test(twoPartMatch[1]) &&
      !PLACEHOLDER_EMAIL_LOCAL_RE.test(twoPartMatch[2]),
  );

  return {
    accepted: true,
    blocked: false,
    role: looksStructuredPersonal ? 'OPS_SUPPLY_CHAIN' : 'GENERIC_FALLBACK',
    deliverability: 'UNCHECKED',
    label: looksStructuredPersonal ? 'Named Corporate Contact' : 'General Storefront Inbox',
    isGenericInbox: !looksStructuredPersonal,
  };
}

/** Prefer consumer domain stem when legal name differs significantly (e.g. "Cot'n Wash Inc." + dropps.com -> "dropps"). */
export function deriveBrandSearchHint(canonicalName: string, domain: string | null): string {
  const cleanedName = canonicalName
    .replace(/(?:[,.\-\s]+\b(?:llc[- ]?bst|inc|llc|ltd|corp|corporation|pbc|plc|gmbh|lp|llp|us|usa)\b\.?)+$/gi, '')
    .replace(/,\s*\b(?:co|company)\b\.?$/i, '')
    .trim();
  const normNameAlnum = cleanedName.toLowerCase().replace(/[^a-z0-9]/g, '');
  const domainStem = (domain || '')
    .replace(/^www\./i, '')
    .split('.')[0]
    ?.toLowerCase()
    .replace(/[^a-z0-9]/g, '');

  if (domainStem && domainStem.length >= 4 && normNameAlnum && !normNameAlnum.includes(domainStem) && !domainStem.includes(normNameAlnum)) {
    return domainStem;
  }
  return cleanedName || canonicalName.trim();
}

interface SelfManufacturerRule {
  reason: string;
  names: RegExp;
  domains: string[];
}

const SELF_MANUFACTURER_RULES: SelfManufacturerRule[] = [
  {
    reason: '自有美国多座日化生产基地 (ECOS / Earth Friendly Products)',
    names: /\b(earth\s*friendly\s*products|ecos\b)\b/i,
    domains: ['ecos.com'],
  },
  {
    reason: '跨国日化自建工厂集团 (Industrias AlEn / AlEn USA)',
    names: /\b(alen\s*usa|industrias\s*alen)\b/i,
    domains: ['alenusa.com'],
  },
  {
    reason: '自有工业及日化生产厂 (Sunshine Makers / Simple Green)',
    names: /\b(sunshine\s*makers|simple\s*green)\b/i,
    domains: ['simplegreen.com'],
  },
  {
    reason: '自有化学生产线与工业洗消制造商 (Jelmar / CLR)',
    names: /\b(jelmar|clr\s*brands)\b/i,
    domains: ['clrbrands.com'],
  },
  {
    reason: '自有加州有机洗护生产工厂 (EO Products)',
    names: /\b(eo\s*products|everyone\s*products)\b/i,
    domains: ['eoproducts.com'],
  },
  {
    reason: '工业涂料与特种化学制造巨头 (Rust-Oleum / RPM)',
    names: /\b(rust-?oleum|rpm\s*international)\b/i,
    domains: ['rustoleum.com'],
  },
  {
    reason: '德国老牌自有工厂环保日化制造商 (Werner & Mertz / Frosch)',
    names: /\b(werner\s*&?\s*mertz|frosch\b)\b/i,
    domains: ['frosch.de', 'frosch-eco.com', 'werner-mertz.com', 'werner-mertz.de'],
  },
  {
    reason: '欧洲/区域大型自有工厂日化制造商 (Sonett / Sodasan / Dalli / McBride / Hayat Kimya / Violeta)',
    names: /\b(sonett\b|sodasan\b|dalli[- ]?group|dalli[- ]?werke|mcbride\s*plc|hayat\s*kimya|bingo\s*(?:deterjan|kaps[üu]l)|evyap\b|violeta\s*d\.?o\.?o\.?)\b/i,
    domains: ['sonett.eu', 'sodasan.com', 'dalli-group.com', 'mcbride.co.uk', 'hayat.com.tr', 'bingo.com.tr', 'violeta.com'],
  },
  {
    reason: '北美代工/工业化学制造商同业竞争者 (非品牌买方)',
    names: /\b(carroll\s*clean|kleen\s*test|canberra\s*corp|diversified\s*chemical|stearns\s*packaging|pdq\s*manufacturing|chemtron|fox\s*manufacturing|portionpac|intercon\s*chemical|ecologic\s*solutions|clean\s*control|vi-?jon|plz\s*corp|kik\s*custom|bradford\s*soap|spartan\s*chemical|betco|nyco\s*products|sunburst\s*chemicals?|synthetic\s*labs|diamond\s*chemical|state\s*industrial\s*products|webb\s*chemical|midlab|abc\s*compounding|u\.?\s*s\.?\s*chemical|envirochem|christeyns|custom\s*compounders|chemco\s*products|pro\s*line\s*chemical|ecochempro|butler\s*chemicals|rockline\s*industries)\b/i,
    domains: ['carrollclean.com', 'canberracorp.com', 'dchem.com', 'kleentest.com', 'stearnspkg.com'],
  },
];

// A supplier advertising its capabilities is not a buyer. Require the request and target product in one sentence.
export function extractSourcingRequest(text: string, url: string, domain: string) {
  if (!domain || !/^https?:\/\//i.test(url) || normalizeDomain(url) !== domain) return null;
  const page = new URL(url);
  if (/\/(?:blogs?|news|careers?|jobs?|reviews?|testimonials?|archive)\b/i.test(page.pathname)) return null;
  if (/\b(?:rfq|rfp|tender|bids?|applications?|submissions?)\s+(?:(?:are|is|has|have|now)\s+)*(?:closed|expired|ended|awarded)\b/i.test(text)) return null;
  for (const line of text.split(/[.!?;\n]+/)) {
    const quote = line.trim().replace(/\s+/g, ' ');
    if (quote.length > 300 || !/^we(?:'re|’re| are)? (?:currently |actively |now )?(?:seek(?:ing)?|look(?:ing)? for|need|invite|request(?:ing)?|accepting)\b/i.test(quote)) continue;
    if (/\b(?:not|no longer|closed|expired|hiring|recruiting|jobs?|manager|director|specialist|engineer|analyst|orders?|deadline|until|before|20\d\d|you|brands?|buyers?|distributors?|resellers?|customers?|raw materials?|packaging|machinery|equipment)\b/i.test(quote)) continue;
    if (!/\b(?:manufacturers?|manufacturing partners?|suppliers?|co-?packers?|OEM|ODM|quotes?|quotations?|bids?|proposals?)\b/i.test(quote)) continue;
    if (!detectCategoriesFromText(quote).length) continue;
    const sourceUrl = page.origin + page.pathname;
    return {
      signalType: 'SOURCING_REQUEST', trustTier: 'STRUCTURED_FACT' as const, severityScore: 25, snapshot: true,
      headline: `官网公开征集供应商或报价：${quote.slice(0, 150)}`,
      summary: '官网出现明确的家清产品寻源表述，采购规模、截止时间及是否仍接受报价需联系确认。',
      sourceConnectorType: 'OFFICIAL_WEBSITE', sourceUrl, verbatimQuotes: [{ quote, url: sourceUrl }],
      dedupKey: 'website-sourcing',
    };
  }
  return null;
}

export function detectSelfManufacturer(
  brandName: string,
  domain?: string,
  pageText?: string,
): { isSelfMfg: boolean; reason: string } {
  const normDom = normalizeDomain(domain);
  const cleanName = String(brandName || '');

  for (const rule of SELF_MANUFACTURER_RULES) {
    if (rule.domains.some((d) => normDom === d || normDom.endsWith(`.${d}`))) {
      return { isSelfMfg: true, reason: rule.reason };
    }
    if (rule.names.test(cleanName)) {
      return { isSelfMfg: true, reason: rule.reason };
    }
  }

  if (pageText) {
    // Ignore explicit outsourcing/negation/testing/fulfillment-warehouse statements so asset-light brands aren't falsely flagged
    const cleaned = pageText
      .replace(/\bwe(?:'re|’re| are)?\s+(?:(?:actively|currently|now)\s+)?(?:seek(?:ing)?|looking for|need)\s+(?:an?\s+)?(?:private[- ]label|oem\/?odm)\s+manufacturers?\b/gi, ' ')
      .replace(/\b(?:we\s+(?:do\s+not|don'?t)\s+(?:own|operate)\s+(?:any\s+)?(?:factories|manufacturing\s+(?:plants?|facilities))|no\s+own\s+(?:factory|manufacturing)|keine\s+eigene\s+(?:produktion|fabrik)|notre\s+partenaire\s+industriel)\b/gi, ' ')
      .replace(/\b(third[- ]party\s+(?:testing|lab|facilities|manufactur(?:er|ing))|manufacturing\s+partners?|contract\s+manufacturers?\s+we\s+partner|partner\s+factories|co-?manufacturers?\s+we\s+work\s+with)\b/gi, ' ')
      .replace(/\b(?:left|leaves|leaving|ship(?:s|ped)?\s+from)\s+our\s+(?:warehouse|fulfillment\s+)?facility\b/gi, ' ')
      .replace(/\b(?:fulfillment|shipping|distribution|storage|3pl|logistics)\s+facilit(?:y|ies)\b/gi, ' ');
    const patterns = [
      /\b(?:we|our\s+company)\s+(?:own|operate)\s+(?:and\s+operate\s+)?(?:\d+\s+|our\s+own\s+)?(?:zero[- ]waste\s+)?(?:manufacturing\s+(?:facilit(?:y|ies)|plants?)|factories|production\s+(?:lines?|facilities|plants?))\b/i,
      /\b(?:vertically\s+integrated\s+manufacturer|in-?house\s+manufacturing\s+(?:plant|facility|capabilities)|private\s+label\s+manufacturer|contract\s+manufacturing\s+(?:services|capabilities)|oem\s*\/?\s*odm\s+manufacturer)\b/i,
      /\b(?:made|manufactured|produced|blended|formulated\s+and\s+manufactured)\s+(?:in\s+(?:the\s+)?(?:usa|u\.s\.a\.|america|germany|europe|[a-z]+)\s+)?(?:in|at)\s+our\s+(?:own|family[- ]owned|zero[- ]waste|certified|state[- ]of[- ]the[- ]art)\s+(?:manufacturing\s+|production\s+)?(?:facilit(?:y|ies)|plants?|factory|factories|site)\b/i,
      /\bwe\s+manufacture\s+(?:all\s+(?:of\s+)?)?our\s+(?:own\s+)?(?:cleaning|laundry|detergent|household|personal\s+care)?\s*products\s+(?:in[- ]house|at\s+our\s+(?:own\s+)?(?:plant|factory|facility))\b/i,
      /\b(?:our\s+own\s+(?:manufacturing|production)\s+(?:plant|facility|facilities|factory)|manufactured\s+in[- ]house\s+(?:at|in)\s+our)\b/i,
      // Multilingual own-factory disclosures (DE, FR, ES, PT, IT, NL, SV/NO/DA/FI, PL, TR, JA, KO, ZH)
      /\b(?:eigene[nr]?\s+(?:produktion|fabrik|fertigung|werk(?:e|en)?|produktionsst[äa]tte)|hergestellt\s+in\s+unserem\s+(?:eigenen\s+)?werk)\b/i,
      /\b(?:(?:notre|nos)\s+(?:propre\s+)?usine|fabriqu[ée]s?\s+dans\s+notre\s+(?:propre\s+)?(?:usine|site\s+de\s+production))\b/i,
      /\b(?:f[áa]brica\s+propia|planta\s+de\s+producci[óo]n\s+propia|produ[çc][ãa]o\s+pr[óo]pria|nuestra\s+propia\s+f[áa]brica)\b/i,
      /\b(?:nostro\s+stabilimento|produzione\s+propria|fabbrica\s+di\s+propriet[àa])\b/i,
      /\b(?:eigen\s+(?:fabriek|productielocatie)|in\s+onze\s+eigen\s+fabriek)\b/i,
      /\b(?:egen\s+(?:fabrik|produktion|produksjon)|v[åa]r\s+egen\s+fabrik|oma\s+tehdas)\b/i,
      /\b(?:w[łl]asna\s+fabryka|w[łl]asny\s+zak[łl]ad\s+produkcyjny)\b/i,
      /\b(?:kendi\s+(?:fabrikam[ıi]z|[üu]retim\s+tesis)|[üu]retim\s+tesislerimizde)/i,
      /(?:自社工場|自社製造工場|自社の工場で製造|자체\s*공장|자체\s*생산\s*공장|自有工厂|自建工厂|自有生产基地)/i,
    ];
    for (const pat of patterns) {
      const m = pat.exec(cleaned);
      if (m && m.index !== undefined) {
        const snippet = cleaned.slice(Math.max(0, m.index - 35), m.index + m[0].length + 55).trim();
        return { isSelfMfg: true, reason: `官网披露自有生产设施 (${snippet.slice(0, 110)})` };
      }
    }
  }

  return { isSelfMfg: false, reason: '' };
}

const GIANT_OWNERSHIP_PREFIX =
  '(?:\\b(?:a|part\\s+of(?:\\s+the)?|owned\\s+by|subsidiary\\s+of|brand\\s+of|eine\\s+marke\\s+(?:von|der)|une\\s+marque\\s+(?:de|du|d\'))\\s+(?:(?:the|groupe|group|konzern)\\s+)?|(?:©|copyright)\\s*(?:\\d{4}\\s*)?)';

const GIANT_OWNERSHIP_RULES: Array<{ parent: string; re: RegExp }> = [
  { parent: 'Procter & Gamble (P&G)', re: new RegExp(`${GIANT_OWNERSHIP_PREFIX}(?:procter\\s*&?\\s*gamble|p&g)\\b`, 'i') },
  { parent: 'Unilever', re: new RegExp(`${GIANT_OWNERSHIP_PREFIX}unilever\\b`, 'i') },
  { parent: 'Henkel AG', re: new RegExp(`${GIANT_OWNERSHIP_PREFIX}henkel\\b`, 'i') },
  { parent: 'SC Johnson', re: new RegExp(`${GIANT_OWNERSHIP_PREFIX}(?:s\\.?c\\.?\\s*johnson)\\b`, 'i') },
  { parent: 'The Clorox Company', re: new RegExp(`${GIANT_OWNERSHIP_PREFIX}(?:the\\s+)?clorox\\s+company\\b`, 'i') },
  { parent: 'Reckitt Benckiser', re: new RegExp(`${GIANT_OWNERSHIP_PREFIX}reckitt(?:\\s+benckiser)?\\b`, 'i') },
  { parent: 'Church & Dwight', re: new RegExp(`${GIANT_OWNERSHIP_PREFIX}church\\s*&?\\s*dwight\\b`, 'i') },
  { parent: 'Colgate-Palmolive', re: new RegExp(`${GIANT_OWNERSHIP_PREFIX}colgate[- ]palmolive\\b`, 'i') },
  { parent: 'Kao / Lion (Japan FMCG Giants)', re: /(?:花王株式会社|ライオン株式会社|©\s*\d{0,4}\s*(?:kao\s+corp|lion\s+corp))/i },
  { parent: 'LG H&H / Aekyung (Korea FMCG Giants)', re: /(?:주식회사\s*lg생활건강|애경산업|©\s*\d{0,4}\s*(?:lg\s*h&h|aekyung))/i },
];

/** Detect explicit parent-company ownership statements on About/Legal pages (multilingual EN/DE/FR/JP/KR). */
export function detectGiantOwnershipDisclosure(pageText: string): { isGiant: boolean; parent: string; reason: string } {
  const text = String(pageText || '');
  if (!text) return { isGiant: false, parent: '', reason: '' };
  for (const r of GIANT_OWNERSHIP_RULES) {
    const m = r.re.exec(text);
    if (m) {
      return { isGiant: true, parent: r.parent, reason: `官网披露归属跨国巨头 (${r.parent}: ${m[0].trim()})` };
    }
  }
  return { isGiant: false, parent: '', reason: '' };
}

/** Shared classifier identifying non-DTC consumer grocery private-label chains and commercial retail distributors (excluding industrial/heavy chemicals). */
export function detectWholesaleBuyerEntity(
  name: string,
  contextText = '',
): {
  isBuyer: boolean;
  buyerKind: 'FOODSERVICE_DISTRIBUTOR' | 'RETAIL_CHAIN' | '';
  label: string;
} {
  const n = String(name || '').trim();
  const combined = `${n} ${contextText}`.trim();

  if (/\b(super\s*markets?|grocery|meijer|publix|h-?e-?b|wegmans|sprouts|fresh\s*market|trader\s*joe|wakefern|shoprite|giant\s*eagle|winco|hy-?vee|albertsons|kroger|whole\s*foods)\b/i.test(combined)) {
    return { isBuyer: true, buyerKind: 'RETAIL_CHAIN', label: '北美商超/连锁零售自有品牌买方' };
  }
  if (/\b(international\s+market\s+brands|wholesale\s+brands|retail\s+partners)\b/i.test(combined)) {
    return { isBuyer: true, buyerKind: 'RETAIL_CHAIN', label: '商超渠道品牌代理/买手机构' };
  }
  return { isBuyer: false, buyerKind: '', label: '' };
}

/** Intercept heavy industrial cleaning, commercial warewashing drums/pails, and janitorial chemical supply lines that do NOT buy consumer pods/sheets/beads. */
export function detectIndustrialCleaningEntity(
  name: string,
  contextText = '',
): { isIndustrial: boolean; reason: string } {
  const n = String(name || '').trim();
  const combined = `${n} ${contextText}`.trim();

  if (
    /\b(sanitary\s+supply|maintenance\s+supply|janitorial|auto-?chlor|detergent\s+services|sanitation\s+strategies|chemical\s+solutions|industrial\s+direct|foodservice\s+distribut|noble\s+chemical|imperial\s+dade|birite|mono\s+machines|supplycore|charm-?tex|morning\s+star\s+industries|valiant\s+integrated|lc\s+industries|goodwill\s+vision|industries\s+for\s+the\s+blind|abvi\/goodwill|greenex\s+cleangroup|ww\.?\s*grainger|w\.w\.\s*grainger|permatex|itw\s+permatex|wd-?40|crc\s+industries|loctite)\b/i.test(
      n,
    )
  ) {
    return { isIndustrial: true, reason: `工业/商用大宗设备清洗或联邦招采壁垒实体 (${n})，非家用零售凝珠/洗衣片目标买方` };
  }

  if (
    /\b(mechanical\s+detergent|pot\s*(?:&|and)\s*pan|chlorinated\s+machine\s+warewash|5\s*gal(?:lon)?\s*pail|commercial\s+warewash|dishmachine\s+detergent|aircraft\s+clean|coil\s+cleaner|floor\s+stripper|heavy\s+soil\s+industrial|inmate\s+tee|labsan\s+ecosolid|ecogreen\s+solid\s+mechanical)\b/i.test(
      combined,
    )
  ) {
    return { isIndustrial: true, reason: '产品属于商用后厨机洗液/工业大桶清洗剂或监狱/军需物资，不匹配家用零售凝珠类目' };
  }

  return { isIndustrial: false, reason: '' };
}

export function detectGiantParent(
  brandName: string,
  domain?: string,
  parentCompany?: string,
): { isGiant: boolean; parent: string; reason: string } {
  const normDom = normalizeDomain(domain);
  const combined = `${brandName} ${parentCompany || ''}`.trim();
  for (const rule of FMCG_GIANT_RULES) {
    if (rule.domains.some((d) => normDom === d || normDom.endsWith(`.${d}`))) {
      return { isGiant: true, parent: rule.parent, reason: `域名归属跨国日化/巨头体系 (${rule.parent})` };
    }
    if (rule.names.test(combined)) {
      return { isGiant: true, parent: rule.parent, reason: `品牌或母公司命中巨头排除库 (${rule.parent})` };
    }
  }
  return { isGiant: false, parent: parentCompany || '', reason: '' };
}

export function classifyShipperType(shipperName: string): ShipperType {
  const text = String(shipperName || '').toLowerCase();
  if (!text) return 'UNKNOWN';
  if (
    /(logistics|freight|forwarding|forwarder|shipping|cargo|maritime|express|supply chain service|warehouse|nvocc|customs\s*broker|brokerage|\b3pl\b|fulfillment|consolidat(?:or|ion)|intermodal|transport(?:ation)?|kuehne\s*\+?\s*nagel|expeditors|c\.?h\.?\s*robinson|flexport|db\s*schenker|\bdhl\b|\bups\s+scs\b|fedex\s+trade|\bdsv\b|bollore|ceva\b|geodis|maersk|damco|cosco\b|oocl\b|yusen|kintetsu|sinotrans|savino\s+del\s+bene|shipbob|shipmonk|\bgxo\b|\bxpo\b|ryder\s+supply|^to\s+(?:the\s+)?order\b)/i.test(
      text,
    )
  ) {
    return 'LOGISTICS';
  }
  if (/(trading|imp\.?\s*&?\s*exp|import\s*(?:&|and)\s*export|commerce|merchandis|sourcing|intl\s*trade|international\s*trade|e-?commerce)/i.test(text)) {
    return 'TRADING_CO';
  }
  if (/(biotech|biotechnology|chemical|daily\s*chem|manufacturing|manufactory|factory|industrial|tech|polymer|packaging|detergent\s*co)/i.test(text)) {
    return 'FACTORY';
  }
  return 'UNKNOWN';
}

export function detectCategoriesFromText(text: string): ProductCategory[] {
  const t = String(text || '').toLowerCase();
  const out = new Set<ProductCategory>();
  // Multi-language laundry pods / capsules (EN/DE/FR/IT/ES/PT/NL/PL/Nordic/Baltic/CEE/EL/RU/UK/TR/JA/KO/TH/ID/VI/AR)
  if (
    /\b(laundry\s*(?:detergent\s*)?(?:pods?|pacs?|capsules?)|detergent\s*(?:pods?|pacs?|capsules?)|wash(?:ing)?\s*(?:pods?|capsules?)|waschkapseln|waschmittel\s*(?:pods?|caps|kapseln)|all-?in-?1\s*pods?|capsules?\s*(?:de\s*)?lessive|lessive\s*(?:en\s*)?(?:capsules?|pods?)|capsule\s*(?:detersivo|lavatrice)|pods?\s*lavatrice|c[aá]psulas?\s*(?:de\s*)?(?:detergente|lavadora|lavar\s*roupa|ropa|roupa)|sab[aã]o\s*(?:l[ií]quido\s*)?em\s*c[aá]psulas?|wascapsules?|wasmiddel\s*(?:pods?|caps)|kapsu[lł]ki\s*(?:do\s*prania|pior[aą]ce)|tv[aä]ttkapslar|tv[aä]ttmedel\s*pods?|vaskekapsler|vaskemiddel\s*kapsler|pyykinpesukapselit|pesukapselit|pesukapslid|prac[ií]\s*kapsle|pracie\s*kapsuly|mos[oó]kapszul[aá]k?|capsule\s*(?:detergent|de\s*sp[aă]lat)|kapsule\s*za\s*pranje|pralne\s*kapsule|kapsula\s*larjeje|deterjen\s*kapsul|vi[eê]n\s*(?:gi[aặ]t|n[uư][oớ]c\s*gi[aặ]t))\b/i.test(t) ||
    /(?:þvottahylki|ve[lļ]as\s*kapsulas|mazg[aā][sš]anas\s*kapsulas|skalbimo\s*kapsul[eė]s|κ[αά]ψουλες\s*(?:πλυντηρ[ιί]ου|απορρυπαντικο[υύ])|капсулы\s*для\s*(?:стирки|стиральной)|капсули\s*(?:для\s*прання|за\s*пране|за\s*перење)|[cç]ama[sş][ıi]r\s*(?:deterjan[ıi]?\s*)?kaps[uü]l[uü]?|kaps[uü]l\s*deterjan|ジェルボール|洗濯\s*カプセル|洗濯洗剤\s*カプセル|洗濯ボール|캡슐세제|세탁캡슐|올인원\s*캡슐|เจลบอลซักผ้า|แคปซูลซักผ้า|كبسولات\s*غسيل)/i.test(t)
  ) {
    out.add('LAUNDRY_PODS');
  }
  // Multi-language dishwasher tablets / pods
  if (
    /\b(dishwasher\s*(?:detergent\s*)?(?:pods?|pacs?|tablets?|tabs?)|dishwashing\s*(?:tablets?|pods?|pacs?)|auto\s*dish(?:washer)?\s*(?:pac|pod|tablet)|sp[uü]lmaschinentabs?|geschirrsp[uü]ltabs?|tablettes?\s*lave-?vaisselle|pastiglie\s*lavastoviglie|pastillas?\s*lavavajillas?|vaatwastabletten|tabletki\s*do\s*zmywarki|maskindisktabletter)\b/i.test(t) ||
    /(?:bula[sş][ıi]k\s*(?:makinesi\s*)?(?:tableti?|kaps[uü]l[uü]?)|食洗機\s*(?:キューブ|タブレット|ジェルタブ)|식기세척기\s*(?:타블렛|캡슐|세제))/i.test(t)
  ) {
    out.add('DISHWASHER_TABLETS');
  }
  // Multi-language in-wash scent booster beads (exclude essential/fragrance oils, droppers, dryer balls & scented liquid detergents)
  const isNonBeadScentItem =
    /\b(scent\s*oil|essential\s*oil|fragrance\s*oil|glass\s*dropper|dropper|wool\s*dryer\s*ball|dryer\s*balls?|liquid\s*(?:laundry\s*)?detergent|bio\s*laundry\s*detergent|room\s*spray|linen\s*spray|reed\s*diffuser|candle)\b/i.test(
      t,
    ) && !/\b(beads?|crystals?|granules?|pearls?|perlen|perles?|perle|perlas?|geurparels?|pere[lł]ki|doftp[aä]rlor|boncu[gğ]u|アロマジュエル|香りビーズ|향기\s*비즈)\b/i.test(t);
  if (
    !isNonBeadScentItem &&
    (/\b(scent\s*boost(?:er|ers)?|laundry\s*(?:scent\s*)?beads?|in-?wash\s*(?:scent|fragrance)\s*(?:booster|beads?)|scent\s*crystals?|w[aä]scheparf[uü]m\s*perlen|perles?\s*de\s*parfum|perle\s*profumate|perlas?\s*de\s*perfume|geurparels?|pere[lł]ki\s*zapachowe|doftp[aä]rlor)\b/i.test(t) ||
      /(?:koku\s*boncu[gğ]u|[cç]ama[sş][ıi]r\s*parf[uü]m|アロマジュエル|香りビーズ|향기부스터|향기\s*비즈)/i.test(t))
  ) {
    out.add('SCENT_BOOSTERS');
  }
  // Multi-language laundry detergent sheets
  if (
    /\b(laundry\s*(?:detergent\s*)?sheets?|detergent\s*sheets?|eco\s*(?:laundry\s*)?strips?|waschstreifen|waschbl[aä]tter|feuilles?\s*(?:de\s*)?lessive|fogli\s*detersivo|l[aá]minas?\s*de\s*detergente|wasstrips?|listki\s*do\s*prania|tv[aä]ttark)\b/i.test(t) ||
    /(?:[cç]ama[sş][ıi]r\s*(?:deterjan[ıi]?\s*)?yapra[gğ][ıi]?|洗濯シート|洗剤シート|시트세제|세탁시트)/i.test(t)
  ) {
    out.add('LAUNDRY_SHEETS');
  }
  return [...out];
}

export function detectAdjacentHomeScentSignal(
  text: string,
  avgPriceUsd: number | null,
): { matched: boolean; segmentHint: string; detail: string } {
  const t = String(text || '').toLowerCase();
  const isLaundryLiquidOrCare = /\b(laundry\s*(?:detergent|soap|wash|liquid|softener)|fabric\s*(?:softener|mist|refresher|spray)|stain\s*remover)\b/i.test(t);
  const isHomeFragrance = /\b(candle|reed\s*diffuser|room\s*spray|linen\s*spray|home\s*fragrance|essential\s*oil|hotel\s*scent|luxury\s*scent)\b/i.test(t);
  const isEcoBabyPet = /\b(baby\s*(?:wash|detergent|bottle\s*wash)|pet\s*(?:odor|stain|shampoo)|plant-?based\s*clean|dish\s*soap|refillable\s*clean)\b/i.test(t);

  if (isLaundryLiquidOrCare) {
    return {
      matched: true,
      segmentHint: 'LAUNDRY_LIQUID_EXPANSION',
      detail: '已售液体洗涤/织物护理产品但尚缺凝珠或留香珠剂型，具备天然扩品契合度',
    };
  }
  if (isHomeFragrance && (avgPriceUsd === null || avgPriceUsd >= 18)) {
    return {
      matched: true,
      segmentHint: 'LUXURY_SCENT_CROSSOVER',
      detail: `高客单价家居香氛品牌${avgPriceUsd ? ` (均价 $${avgPriceUsd.toFixed(0)})` : ''}，适合推出同名香氛洗衣凝珠/留香珠 ODM 周边`,
    };
  }
  if (isEcoBabyPet) {
    return {
      matched: true,
      segmentHint: 'ECO_BABY_HOME_CROSSOVER',
      detail: '环保/母婴/宠物家居清洁品牌，具备温和植物基 ODM 凝珠扩品需求',
    };
  }
  return { matched: false, segmentHint: '', detail: '' };
}

export function parsePackCountAndUnitPrice(title: string, priceUsd: number | null): { packCount: number | null; pricePerUnit: number | null } {
  const m = String(title || '').match(/\b(\d{1,4})\s*(?:-\s*)?(?:ct|count|pods?|pacs?|tabs?|tablets?|sheets?|loads?|capsules?)\b/i);
  const packCount = m ? Number(m[1]) : null;
  if (packCount && packCount > 0 && packCount <= 1000 && priceUsd && priceUsd > 0) {
    return { packCount, pricePerUnit: Number((priceUsd / packCount).toFixed(4)) };
  }
  return { packCount: packCount && packCount > 0 ? packCount : null, pricePerUnit: null };
}

export interface ReviewItem {
  rating: number;
  text: string;
  url?: string;
  date?: string;
}

export interface ClusteredDefect {
  signalType: string;
  headline: string;
  count: number;
  sampleSize: number;
  severityScore: number;
  quotes: Array<{ quote: string; url: string; date?: string; rating?: number }>;
}

const POSITIVE_REVIEW_PRAISE_RE =
  /\b(nothing\s+but\s+great\s+results?|works?\s+(?:great|amazing|wonderfully|well)|dissolves?\s+(?:easily|completely|well|fast|quickly|cleanly|great)|no\s+residue|zero\s+residue|never\s+(?:left|had)\s+(?:any\s+)?(?:residue|issues?|problems?))\b/i;

const DEFECT_PATTERNS: Array<{ type: string; label: string; regex: RegExp; negate?: RegExp; weight: number }> = [
  {
    type: 'DISSOLUTION_FAILURE',
    label: '冷水不溶 / 胶膜残留粘衣',
    regex: /\b(didn'?t\s*dissolve|did\s*not\s*dissolve|not\s*dissolv(?:e|ing)|doesn'?t\s*dissolve|won'?t\s*dissolve|never\s*dissolves?|fail(?:ed|s)?\s*to\s*dissolve|undissolved|cold\s*water\b[^.!?]{0,50}\b(?:residue|film|gunk|blob|not\s*dissolv|didn'?t\s*dissolv|undissolved)|(?:residue|film|gunk|blob|not\s*dissolv|didn'?t\s*dissolv|undissolved)[^.!?]{0,50}\bcold\s*water|plastic\s*residue|gunk|slimy\s*film|stuck\s*to\s*clothes|melted\s*blob|left\s*(?:a\s*)?(?:sticky\s*|plastic\s*)?film)\b/i,
    negate: /\b(?:no|zero|without|never\s+(?:left|had))\s+(?:any\s+)?(?:plastic\s*|sticky\s*)?(?:residue|film|gunk)\b/i,
    weight: 24,
  },
  {
    type: 'LEAKAGE',
    label: '运输爆珠 / 袋内漏液',
    regex: /\b((?:pods?|pacs?|capsules?|packs?|them|several|half|many)\s+(?:were\s+|had\s+)?(?:burst|busted|popped|ruptured|exploded)|burst\s+(?:open|in\s+transit|in\s+the\s+(?:bag|box|mail)|during\s+shipping)|busted|leak(?:ing|ed|s)?|ruptured|exploded|mess\s*in\s*the\s*bag|oozing|sticky\s*mess)\b/i,
    negate: /\b(?:never|not|didn'?t|no|zero)\s+(?:leak(?:ed|ing|s)?|burst|popped|ruptured)|burst\s+of\s+(?:fresh|scent|fragrance|clean)\b/i,
    weight: 23,
  },
  {
    type: 'CLUMPING',
    label: '受潮粘连 / 凝珠结块成团',
    regex: /\b(stuck\s*together|clump(?:ed|ing|s)?|fused\s*together|melted\s*together|one\s*big\s*lump|brick\s+of\s+pods|turned\s+into\s+a\s+brick|humid(?:ity)?\s+(?:ruined|clump|stuck|melt))\b/i,
    negate: /\b(?:never|no|not|doesn'?t|didn'?t)\s+(?:clump(?:ed|ing|s)?|stick\s+together|stuck\s+together)\b/i,
    weight: 22,
  },
  {
    type: 'PACKAGING_DAMAGE',
    label: '包装破损 / 儿童锁或拉链易坏',
    regex: /\b(zipper\s*(?:broke|broken|won'?t\s*close)|won'?t\s*reseal|child\s*lock\s*(?:broke|broken|hard|impossible|failed|doesn'?t\s*work)|bag\s*ripped|broken\s*lid|crushed\s*box|package\s*opened|seal\s*broken)\b/i,
    weight: 18,
  },
  {
    type: 'PERFORMANCE_ODOR',
    label: '留香过淡 / 去污不足或异味',
    regex: /\b(no\s*scent|smells?\s*(?:bad|terrible|awful|weird|horrible)|chemical\s*smell|doesn'?t\s*clean|weak\s*clean|(?:didn'?t|doesn'?t|failed\s+to)\s+(?:remove|get\s+out)\s+stains?|left\s+(?:blue|white|oily)?\s*stains?|stink(?:s|y)?|rancid)\b/i,
    weight: 16,
  },
];

export function clusterReviewDefects(reviews: ReviewItem[]): ClusteredDefect[] {
  const lowReviews = reviews.filter((r) => {
    if (r.rating > 3 || !r.text || r.text.trim().length <= 10) return false;
    // Keep 1-2 star mixed reviews if they express explicit defects, even if they start with praise
    if (POSITIVE_REVIEW_PRAISE_RE.test(r.text)) {
      if (r.rating <= 2 && /\b(but|however|unfortunately|although)\b/i.test(r.text)) {
        return true;
      }
      return false;
    }
    return true;
  });
  if (!lowReviews.length) return [];
  const sampleSize = reviews.length;
  const results: ClusteredDefect[] = [];

  for (const pat of DEFECT_PATTERNS) {
    const matched = lowReviews.filter((r) => pat.regex.test(r.text) && !(pat.negate && pat.negate.test(r.text)));
    if (matched.length === 0) continue;
    const ratio = matched.length / Math.max(1, lowReviews.length);
    const boost = matched.length >= 3 ? 3 : 0;
    const isSingleSample = matched.length === 1;
    results.push({
      signalType: pat.type,
      headline: isSingleSample
        ? `单条抽样差评参考：提及「${pat.label}」(样本量 1，待扩充评论验证)`
        : `近 ${sampleSize} 条抽样评价中 ${matched.length} 条低分反馈指向「${pat.label}」(占差评 ${(ratio * 100).toFixed(0)}%)`,
      count: matched.length,
      sampleSize,
      severityScore: isSingleSample ? 10 : Math.min(25, pat.weight + boost),
      quotes: matched.slice(0, 3).map((r) => ({
        quote: r.text.trim().slice(0, 320),
        url: r.url || '',
        date: r.date,
        rating: r.rating,
      })),
    });
  }
  return results.sort((a, b) => b.count - a.count);
}

export class BrandIdentityConflict extends Error {}

export interface UpsertBrandInput {
  canonicalName: string;
  website?: string;
  domain?: string;
  aliases?: string[];
  parentCompany?: string;
  icpSegment?: IcpSegment;
  hqCountry?: string;
  estimatedHeadcount?: number | null;
  estimatedMonthlyUnits?: number | null;
  estimatedMonthlyTraffic?: number | null;
  storefrontPlatform?: string;
  amazonStoreUrl?: string;
  linkedinUrl?: string;
  categories?: ProductCategory[];
  discoverySource: string;
  metadata?: Record<string, unknown>;
}

export async function upsertBrandEntity(
  pool: pg.Pool,
  workspaceId: string,
  input: UpsertBrandInput,
): Promise<{ id: string; icpSegment: IcpSegment; created: boolean; canonicalName: string; normalizedDomain: string | null }> {
  const rawName = String(input.canonicalName || '').trim();
  const cleanedCanonicalName = cleanCanonicalBrandName(rawName) || rawName;
  const normDomain = normalizeDomain(input.domain || input.website);
  const normName = normalizeCompanyName(cleanedCanonicalName);
  const giant = detectGiantParent(cleanedCanonicalName, normDomain, input.parentCompany);
  const selfMfg = detectSelfManufacturer(cleanedCanonicalName, normDomain);
  const industrial = detectIndustrialCleaningEntity(cleanedCanonicalName);
  const garbage = isGarbageOrGenericBrandName(cleanedCanonicalName);
  const inferredCountry = input.hqCountry || inferMarketCountry(normDomain);

  // Check workspace user-trained exclusion keywords (cached 60s per workspace)
  let customExclusions = wsExclusionsCache.get(workspaceId);
  if (!customExclusions) {
    const wsRes = await pool.query<{ excluded_brand_patterns: string[] }>(
      'SELECT excluded_brand_patterns FROM workspaces WHERE id = $1',
      [workspaceId],
    );
    customExclusions = wsRes.rows[0]?.excluded_brand_patterns || [];
    wsExclusionsCache.set(workspaceId, customExclusions);
  }
  const customExcluded = customExclusions.some((p) => {
    const clean = p.trim().toLowerCase();
    return clean && (normDomain === clean || normName.includes(clean));
  });

  let effectiveSegment: IcpSegment = input.icpSegment || 'A1_NATIVE';
  let exclusionReason = '';
  if (giant.isGiant) {
    effectiveSegment = 'EXCLUDED_GIANT';
    exclusionReason = giant.reason;
  } else if (selfMfg.isSelfMfg) {
    effectiveSegment = 'SELF_MANUFACTURER';
    exclusionReason = selfMfg.reason;
  } else if (industrial.isIndustrial) {
    effectiveSegment = 'REJECTED';
    exclusionReason = industrial.reason;
  } else if (garbage.isGarbage && !normDomain) {
    effectiveSegment = 'REJECTED';
    exclusionReason = garbage.reason;
  } else if (input.icpSegment === 'SELF_MANUFACTURER') {
    effectiveSegment = 'SELF_MANUFACTURER';
    exclusionReason = String(input.metadata?.exclusion_reason || '官网披露自有生产工厂');
  } else if (customExcluded) {
    effectiveSegment = 'REJECTED';
    exclusionReason = '命中工作区排除规则';
  }

  // 1. Exact normalized_domain match
  let existing = normDomain
    ? (
        await pool.query<{ id: string; canonical_name: string; icp_segment: IcpSegment; normalized_domain: string | null }>(
          `SELECT id, canonical_name, icp_segment, normalized_domain
           FROM brands WHERE workspace_id = $1 AND normalized_domain = $2 LIMIT 1`,
          [workspaceId, normDomain],
        )
      ).rows[0]
    : undefined;

  // Name similarity is a review hint, never authority to merge two domains.
  if (!existing && normName.length >= 3) {
    const matches = await pool.query<{
      id: string; canonical_name: string; icp_segment: IcpSegment; normalized_domain: string | null;
      same_source: boolean;
    }>(
      `SELECT id, canonical_name, icp_segment, normalized_domain, $5 = ANY(discovery_sources) AS same_source
       FROM brands WHERE workspace_id = $1 AND (normalized_name = $2 OR $3 = ANY(aliases))
         AND ($4 = '' OR NULLIF(normalized_domain, '') IS NULL) LIMIT 2`,
      [workspaceId, normName, rawName, normDomain, input.discoverySource],
    );
    if (matches.rows.length > 1 || (matches.rows[0] && !matches.rows[0].same_source)) {
      throw new BrandIdentityConflict(`同名企业缺少唯一归属证据，暂不合并：${rawName}`);
    }
    existing = matches.rows[0];
  }

  const aliases = [...new Set([rawName, cleanedCanonicalName, ...(input.aliases || [])].filter(Boolean))];
  const categories = [...new Set(input.categories || [])];

  if (existing) {
    // Keep EXCLUDED_GIANT & SELF_MANUFACTURER sticky unless explicitly overridden, upgrade A2->A1 if native pod SKU found
    let mergedSegment = existing.icp_segment;
    if (effectiveSegment === 'EXCLUDED_GIANT' || existing.icp_segment === 'EXCLUDED_GIANT') {
      mergedSegment = 'EXCLUDED_GIANT';
    } else if (effectiveSegment === 'SELF_MANUFACTURER' || existing.icp_segment === 'SELF_MANUFACTURER') {
      mergedSegment = 'SELF_MANUFACTURER';
    } else if (effectiveSegment === 'REJECTED' || existing.icp_segment === 'REJECTED') {
      mergedSegment = 'REJECTED';
    } else if (effectiveSegment === 'A1_NATIVE' && existing.icp_segment !== 'A1_NATIVE') {
      mergedSegment = 'A1_NATIVE';
    } else if (existing.icp_segment === 'BELOW_MOQ' && (effectiveSegment === 'A1_NATIVE' || effectiveSegment === 'A2_ADJACENT')) {
      mergedSegment = effectiveSegment;
    }

    const updated = await pool.query<{ id: string; icp_segment: IcpSegment; canonical_name: string; normalized_domain: string | null }>(
      `UPDATE brands SET
        canonical_name = CASE WHEN canonical_name ~ '^[‡†*•·]' THEN $18 ELSE canonical_name END,
        normalized_domain = COALESCE(NULLIF(normalized_domain, ''), NULLIF($3, '')),
        website = COALESCE(NULLIF(website, ''), $4, ''),
        aliases = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(aliases || $5::text[]) AS x WHERE x <> '')),
        parent_company = COALESCE(NULLIF($6, ''), parent_company),
        icp_segment = $7,
        exclusion_reason = COALESCE(NULLIF($8, ''), exclusion_reason),
        hq_country = CASE WHEN $19 <> 'US' AND hq_country = 'US' THEN $19 ELSE hq_country END,
        estimated_headcount = COALESCE($9, estimated_headcount),
        estimated_monthly_units = COALESCE($10, estimated_monthly_units),
        estimated_monthly_traffic = COALESCE($11, estimated_monthly_traffic),
        storefront_platform = CASE WHEN $12 <> 'UNKNOWN' THEN $12 ELSE storefront_platform END,
        amazon_store_url = COALESCE(NULLIF($13, ''), amazon_store_url),
        linkedin_url = COALESCE(NULLIF($14, ''), linkedin_url),
        product_categories = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(product_categories || $15::text[]) AS x WHERE x <> '')),
        discovery_sources = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(discovery_sources || ARRAY[$16]::text[]) AS x WHERE x <> '')),
        metadata = metadata || $17::jsonb,
        updated_at = NOW()
       WHERE id = $1 AND workspace_id = $2
       RETURNING id, icp_segment, canonical_name, normalized_domain`,
      [
        existing.id,
        workspaceId,
        normDomain,
        input.website || (normDomain ? `https://${normDomain}` : ''),
        aliases,
        giant.parent || input.parentCompany || '',
        mergedSegment,
        exclusionReason,
        input.estimatedHeadcount ?? null,
        input.estimatedMonthlyUnits ?? null,
        input.estimatedMonthlyTraffic ?? null,
        input.storefrontPlatform || 'UNKNOWN',
        input.amazonStoreUrl || '',
        input.linkedinUrl || '',
        categories,
        input.discoverySource,
        JSON.stringify(input.metadata || {}),
        cleanedCanonicalName,
        inferredCountry,
      ],
    );

    const row = updated.rows[0];
    return {
      id: row.id,
      icpSegment: row.icp_segment,
      created: false,
      canonicalName: row.canonical_name,
      normalizedDomain: row.normalized_domain,
    };
  }

  const inserted = await pool.query<{ id: string; icp_segment: IcpSegment; canonical_name: string; normalized_domain: string | null }>(
    `INSERT INTO brands (
      workspace_id, canonical_name, normalized_name, normalized_domain, website, aliases,
      parent_company, icp_segment, exclusion_reason, hq_country, estimated_headcount,
      estimated_monthly_units, estimated_monthly_traffic, storefront_platform, amazon_store_url,
      linkedin_url, product_categories, discovery_sources, first_seen_source, metadata
    ) VALUES ($1,$2,$3,NULLIF($4,''),$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20::jsonb)
    RETURNING id, icp_segment, canonical_name, normalized_domain`,
    [
      workspaceId,
      cleanedCanonicalName,
      normName || normDomain || 'brand',
      normDomain,
      input.website || (normDomain ? `https://${normDomain}` : ''),
      aliases,
      giant.parent || input.parentCompany || '',
      effectiveSegment,
      exclusionReason,
      inferredCountry,
      input.estimatedHeadcount ?? null,
      input.estimatedMonthlyUnits ?? null,
      input.estimatedMonthlyTraffic ?? null,
      input.storefrontPlatform || 'UNKNOWN',
      input.amazonStoreUrl || '',
      input.linkedinUrl || '',
      categories,
      [input.discoverySource],
      input.discoverySource,
      JSON.stringify(input.metadata || {}),
    ],
  );

  const row = inserted.rows[0];
  await linkCustomsByTrgm(pool, workspaceId, row.id, normName, row.canonical_name, aliases);
  return {
    id: row.id,
    icpSegment: row.icp_segment,
    created: true,
    canonicalName: row.canonical_name,
    normalizedDomain: row.normalized_domain,
  };
}

const BENIGN_CONSIGNEE_EXTRA_TOKENS = new Set([
  'the', 'of', 'and', 'for', 'home', 'care', 'clean', 'cleaning', 'laundry', 'soap', 'detergent',
  'household', 'consumer', 'direct', 'retail', 'north', 'america', 'canada', 'uk', 'eu', 'europe',
  'global', 'worldwide', 'distribution', 'distributors', 'supply', 'supplies', 'essentials',
  'living', 'naturals', 'natural', 'organic', 'eco', 'works', 'brand', 'goods', 'solutions',
]);

const CUSTOMS_OFF_INDUSTRY_CARGO_RE =
  /\b(dog\s*(?:cleansing|cleaning|grooming)?\s*(?:towels?|wipes?|shampoo|treats?|food)|pet\s*(?:wipes?|towels?|shampoo|food|treats?|grooming|care)|cat\s*(?:litter|food|treats?|wipes?)|animal\s*feed|blueberr(?:y|ies)|strawberr(?:y|ies)|raspberr(?:y|ies)|grapes?\b|fruit\s*jelly|fresh\s*fruit|avocados?|bananas?|mangoes?|chocolate|cookies?|macadamia\s*nuts?|chicken|boneless|seafood|coffee\s*beans?|led\s*display|playing\s*cards?|silicone\s*wristband|microfiber\s*(?:towel|suede|cloth)|huggies\s*wipes?|baby\s*wipes?|personal\s*deodorants?|aerosols?\s*un\s*number|cold\s*storage|roller\s*shutter|air\s*compressor|bucket\s*elevator|auger\s*feeder|heads\s*weigher|labeling\s*machine|glass\s*cup|dome\s*tent|kayak|iron\s*door|aluminum\s*door|window\s*set|storage\s*locker|non\s*slip\s*mat|refrigerator|oven\s*drawer)\b/i;

const CUSTOMS_OFF_INDUSTRY_CONSIGNEE_RE =
  /\b(dog|dogs|pet|pets|cat|cats|fruit|fruits|berry|berries|produce|farms?|foods?|bakery|beverage|meat|seafood|coffee|brewery|winery|auto|motors?|electronics|semiconductor|apparel|garment|furniture|construction|steel|solar|mining)\b/i;

function normalizeConsigneeForBrandMatch(raw: string): string {
  const stripped = String(raw || '')
    .replace(/\bc\/o\b.*$/i, ' ')
    .replace(/\bd\/?b\/?a\b/gi, ' ')
    .replace(/\b(?:fba|amazon\s*fba|warehouse|fulfillment|logistics)\b/gi, ' ');
  return normalizeCompanyName(stripped);
}

/**
 * Strict consignee-to-brand alignment guard preventing cross-industry collisions
 * (e.g. "DIRTY DOG LABS LLC C/O FBA" != "Dirty Labs"; "THE FRESH WAVE FRUIT LLC" != "Fresh Wave").
 */
export function doesCustomsConsigneeMatchBrand(
  consigneeRaw: string,
  brandName: string,
  aliases: string[] = [],
): boolean {
  const normConsignee = normalizeConsigneeForBrandMatch(consigneeRaw);
  if (!normConsignee || normConsignee.length < 3) return false;
  const consigneeTokens = normConsignee.split(' ').filter((t) => t && t !== 'the');
  if (consigneeTokens.length === 0) return false;
  const consigneeCompact = consigneeTokens.join('');

  const candidates = [...new Set([brandName, ...aliases].filter(Boolean))];
  for (const cand of candidates) {
    const normCand = normalizeConsigneeForBrandMatch(cand);
    if (!normCand || normCand.length < 3) continue;
    const candTokens = normCand.split(' ').filter((t) => t && t !== 'the');
    if (candTokens.length === 0) continue;
    const candCompact = candTokens.join('');

    if (normConsignee === normCand || consigneeCompact === candCompact) return true;

    const candSet = new Set(candTokens);
    const consigneeSet = new Set(consigneeTokens);

    // Every core token of the brand name must appear in the consignee
    if (!candTokens.every((t) => consigneeSet.has(t))) continue;

    // Any extra token introduced by the consignee must be a benign home-care/geo modifier,
    // NEVER a distinguishing or off-industry word like "dog" or "fruit"
    const extraTokens = consigneeTokens.filter((t) => !candSet.has(t));
    if (extraTokens.every((t) => BENIGN_CONSIGNEE_EXTRA_TOKENS.has(t))) {
      return true;
    }
  }
  return false;
}

/**
 * Strict cargo relevance guard for household laundry/dishwashing customs bills of lading.
 * Rejects pet wipes/towels, fresh produce/food, electronics, microfiber towels, personal deodorants, etc.,
 * even when an upstream API returned a broad 3402 HS heading.
 */
export function isHouseholdCleaningCustomsCargo(
  hsCode: string,
  productDesc: string,
  consigneeRaw = '',
): boolean {
  const hs = String(hsCode || '').trim();
  const desc = String(productDesc || '').trim();
  const consignee = String(consigneeRaw || '').trim();

  const hasExplicitLaundryDishDesc =
    /\b(detergent|laundry|dishwash(?:er|ing)?|washing\s+(?:pod|pods|capsule|capsules|powder|liquid|sheet|sheets)|laundry\s+(?:pod|pods|pac|pacs|sheet|sheets|soap|booster)|cleaning\s+(?:pod|pods|tablet|tablets|capsule|capsules)|scent\s*booster|fabric\s*softener|stain\s*remover|household\s+clean(?:er|ing)|surface\s+clean(?:er|ing)|dish\s*soap|liquid\s*soap|pva\s*film|water[- ]soluble\s*film)\b/i.test(
      desc,
    );

  // Hard reject obvious off-industry consignees (e.g. "DIRTY DOG LABS", "THE FRESH WAVE FRUIT LLC")
  if (consignee && CUSTOMS_OFF_INDUSTRY_CONSIGNEE_RE.test(consignee) && !hasExplicitLaundryDishDesc) {
    return false;
  }

  // Hard reject off-industry cargo descriptions (pet cleansing towels, blueberries, LED display, fruit jelly, microfiber towels, etc.)
  if (desc && CUSTOMS_OFF_INDUSTRY_CARGO_RE.test(desc) && !hasExplicitLaundryDishDesc) {
    return false;
  }

  if (hasExplicitLaundryDishDesc) return true;

  // Accept genuine non-empty 3401/3402/3405 HS codes only when description isn't off-industry or unrelated
  if (/^340[125]/i.test(hs)) {
    if (!desc) return true;
    // Reject generic non-detergent cargo that happens to sit under 3402 (e.g. pet towels, car wash, cosmetics/wipes)
    if (/\b(dog|pet|cat|towels?|wipes?|cosmetics?|deodorant|shampoo|conditioner|lotion|serum|makeup|toothpaste|mouthwash|car\s*wash|auto\s*wash|tire|wax|polish)\b/i.test(desc)) {
      return false;
    }
    return true;
  }

  return false;
}

async function linkCustomsByTrgm(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  normName: string,
  canonicalName?: string,
  knownAliases?: string[],
) {
  if (!normName || normName.length < 4) return;
  let canonical = canonicalName || '';
  let aliases = knownAliases || [];
  if (!canonical) {
    const brandMeta = await pool.query<{ canonical_name: string; aliases: string[] }>(
      'SELECT canonical_name, aliases FROM brands WHERE id = $1 AND workspace_id = $2',
      [brandId, workspaceId],
    );
    canonical = brandMeta.rows[0]?.canonical_name || normName;
    aliases = brandMeta.rows[0]?.aliases || [];
  }

  const candidates = await pool.query<{ id: string; consignee_raw: string; hs_code: string; product_desc: string }>(
    `SELECT id, consignee_raw, hs_code, product_desc
     FROM customs_shipments
     WHERE workspace_id = $1 AND brand_id IS NULL
       AND (consignee_normalized = $2 OR (consignee_normalized % $2 AND similarity(consignee_normalized, $2) >= 0.72))`,
    [workspaceId, normName],
  );
  const matchedIds = candidates.rows
    .filter(
      (row) =>
        doesCustomsConsigneeMatchBrand(row.consignee_raw, canonical, aliases) &&
        isHouseholdCleaningCustomsCargo(row.hs_code, row.product_desc, row.consignee_raw),
    )
    .map((r) => r.id);

  if (matchedIds.length > 0) {
    await pool.query(`UPDATE customs_shipments SET brand_id = $1,
      evidence_state = CASE WHEN evidence_state = 'REPORTED' THEN evidence_state ELSE 'LEGACY_MATCH' END
      WHERE id = ANY($2::uuid[]) AND brand_id IS NULL`, [brandId, matchedIds]);
  }
}

export async function upsertSku(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  sku: {
    channel: 'SHOPIFY' | 'WOOCOMMERCE' | 'AMAZON' | 'RETAIL' | 'EPA_REGISTRY';
    externalSkuId: string;
    category: string;
    title: string;
    packCount?: number | null;
    priceUsd?: number | null;
    pricePerUnit?: number | null;
    chamberType?: string;
    packagingFormat?: string;
    monthlyBoughtBadge?: string;
    bsrRank?: number | null;
    rating?: number | null;
    reviewCount?: number | null;
    inStock?: boolean;
    productUrl?: string;
    rawAttributes?: Record<string, unknown>;
  },
): Promise<string> {
  const res = await pool.query<{ id: string }>(
    `INSERT INTO brand_skus (
      workspace_id, brand_id, channel, external_sku_id, category, title,
      pack_count, price_usd, price_per_unit, chamber_type, packaging_format,
      monthly_bought_badge, bsr_rank, rating, review_count, in_stock, product_url, raw_attributes, observed_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18::jsonb,NOW())
    ON CONFLICT (workspace_id, brand_id, channel, external_sku_id) DO UPDATE SET
      category = EXCLUDED.category,
      title = EXCLUDED.title,
      pack_count = COALESCE(EXCLUDED.pack_count, brand_skus.pack_count),
      price_usd = COALESCE(EXCLUDED.price_usd, brand_skus.price_usd),
      price_per_unit = COALESCE(EXCLUDED.price_per_unit, brand_skus.price_per_unit),
      chamber_type = COALESCE(NULLIF(EXCLUDED.chamber_type,''), brand_skus.chamber_type),
      packaging_format = COALESCE(NULLIF(EXCLUDED.packaging_format,''), brand_skus.packaging_format),
      monthly_bought_badge = COALESCE(NULLIF(EXCLUDED.monthly_bought_badge,''), brand_skus.monthly_bought_badge),
      bsr_rank = COALESCE(EXCLUDED.bsr_rank, brand_skus.bsr_rank),
      rating = COALESCE(EXCLUDED.rating, brand_skus.rating),
      review_count = COALESCE(EXCLUDED.review_count, brand_skus.review_count),
      in_stock = EXCLUDED.in_stock,
      product_url = COALESCE(NULLIF(EXCLUDED.product_url,''), brand_skus.product_url),
      raw_attributes = brand_skus.raw_attributes || EXCLUDED.raw_attributes,
      observed_at = NOW()
    RETURNING id`,
    [
      workspaceId, brandId, sku.channel, sku.externalSkuId, sku.category, sku.title.slice(0, 240),
      sku.packCount ?? null, sku.priceUsd ?? null, sku.pricePerUnit ?? null,
      sku.chamberType || '', sku.packagingFormat || '', sku.monthlyBoughtBadge || '',
      sku.bsrRank ?? null, sku.rating ?? null, sku.reviewCount ?? null,
      sku.inStock !== false, sku.productUrl || '', JSON.stringify(sku.rawAttributes || {}),
    ],
  );
  return res.rows[0].id;
}

export async function upsertSignal(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  sig: {
    skuId?: string | null;
    signalType: string;
    trustTier: TrustTier;
    severityScore: number;
    sampleSize?: number;
    /** Exact rollup from persisted rows, not a high-water mark from one observation. */
    snapshot?: boolean;
    headline: string;
    summary: string;
    verbatimQuotes?: Array<Record<string, unknown>>;
    sourceConnectorType: string;
    sourceUrl?: string;
    dedupKey?: string;
  },
): Promise<string> {
  // When an explicit dedupKey is provided, deduplicate across connectors so the exact same fact (e.g. shelf SKU,
  // stockout, country rank, SEC Form D) never generates duplicate signals when probed from multiple sources.
  // One country snapshot keeps its original key even when it crosses rank 50.
  const fingerprintType = sig.signalType === 'LOCAL_MARKET_PRESENCE' ? 'LOCAL_MARKET_TOP_50' : sig.signalType;
  const fingerprintInput = sig.dedupKey
    ? `${brandId}:${fingerprintType}:${sig.dedupKey}`
    : `${brandId}:${sig.signalType}:${sig.sourceConnectorType}:${sig.headline}`;
  const fingerprint = createHash('sha256').update(fingerprintInput).digest('hex');

  const res = await pool.query<{ id: string }>(
    `INSERT INTO commercial_signals (
      workspace_id, brand_id, sku_id, fingerprint, signal_type, trust_tier,
      severity_score, sample_size, headline, summary, verbatim_quotes, source_connector_type, source_url, observed_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,NOW())
    ON CONFLICT (workspace_id, fingerprint) DO UPDATE SET
      signal_type = EXCLUDED.signal_type,
      trust_tier = CASE WHEN $14 THEN EXCLUDED.trust_tier ELSE commercial_signals.trust_tier END,
      severity_score = CASE WHEN $14 THEN EXCLUDED.severity_score ELSE GREATEST(commercial_signals.severity_score, EXCLUDED.severity_score) END,
      sample_size = CASE WHEN $14 THEN EXCLUDED.sample_size ELSE GREATEST(commercial_signals.sample_size, EXCLUDED.sample_size) END,
      source_url = CASE WHEN $14 THEN EXCLUDED.source_url ELSE commercial_signals.source_url END,
      headline = EXCLUDED.headline,
      summary = EXCLUDED.summary,
      verbatim_quotes = CASE
        WHEN jsonb_array_length(EXCLUDED.verbatim_quotes) > 0 THEN EXCLUDED.verbatim_quotes
        ELSE commercial_signals.verbatim_quotes
      END,
      observed_at = NOW()
    RETURNING id`,
    [
      workspaceId, brandId, sig.skuId ?? null, fingerprint, sig.signalType, sig.trustTier,
      sig.severityScore, sig.sampleSize ?? 1, sig.headline.slice(0, 300), sig.summary.slice(0, 2000),
      JSON.stringify(sig.verbatimQuotes || []), sig.sourceConnectorType, sig.sourceUrl || '', sig.snapshot ?? false,
    ],
  );
  return res.rows[0].id;
}

export async function upsertContact(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  contact: {
    fullName: string;
    jobTitle?: string;
    seniorityRole: SeniorityRole;
    email?: string;
    deliverability: 'DELIVERABLE' | 'CATCH_ALL' | 'MX_VALID' | 'LINKEDIN_ONLY' | 'INVALID' | 'CS_BLOCKED' | 'UNCHECKED';
    linkedinUrl?: string;
    sourceProvider: string;
    sourceUrl?: string;
    confidenceScore?: number;
    tenureStatus?: 'ACTIVE_CONFIRMED' | 'LIKELY_DEPARTED' | 'UNCONFIRMED';
    verificationNotes?: string;
  },
): Promise<string> {
  const emailClean = (contact.email || '').trim().toLowerCase();
  const liClean = (contact.linkedinUrl || '').trim();
  const fullNameClean = (contact.fullName || 'Decision Maker').trim();
  const isNamedPerson =
    fullNameClean.length >= 3 &&
    !/^(Decision Maker|Business Contact|Wholesale|Storefront|Founder \/ Supply Chain|Named Corporate Contact|General Storefront Inbox|Executive Contact|Operations \/ Corporate Contact)/i.test(
      fullNameClean,
    );
  const verifiedAt = ['DELIVERABLE', 'CATCH_ALL', 'MX_VALID', 'INVALID', 'CS_BLOCKED'].includes(contact.deliverability)
    ? new Date().toISOString()
    : null;
  const computedConfidence =
    typeof contact.confidenceScore === 'number'
      ? Math.max(0, Math.min(100, Math.round(contact.confidenceScore)))
      : contact.deliverability === 'DELIVERABLE'
        ? 92
        : contact.deliverability === 'CATCH_ALL'
          ? 65
          : contact.deliverability === 'MX_VALID'
            ? contact.seniorityRole === 'GENERIC_FALLBACK'
              ? 45
              : 70
            : contact.deliverability === 'LINKEDIN_ONLY'
              ? 60
              : 50;
  const nextTenureIn = contact.tenureStatus || 'UNCONFIRMED';
  const nextNotesIn = (contact.verificationNotes || '').slice(0, 260);

  // Locate any existing row for the same email, LinkedIn profile, or named executive on this brand
  let existingRow:
    | {
        id: string;
        email: string;
        linkedin_url: string;
        deliverability: string;
        seniority_role: string;
        source_provider: string;
        confidence_score: number;
        tenure_status: string;
        verification_notes: string;
        rejected_by_user: boolean;
      }
    | undefined;

  if (emailClean) {
    existingRow = (
      await pool.query<{
        id: string;
        email: string;
        linkedin_url: string;
        deliverability: string;
        seniority_role: string;
        source_provider: string;
        confidence_score: number;
        tenure_status: string;
        verification_notes: string;
        rejected_by_user: boolean;
      }>(
        `SELECT id, email, linkedin_url, deliverability, seniority_role, source_provider,
                COALESCE(confidence_score, 50) AS confidence_score,
                COALESCE(tenure_status, 'UNCONFIRMED') AS tenure_status,
                COALESCE(verification_notes, '') AS verification_notes,
                COALESCE(rejected_by_user, FALSE) AS rejected_by_user
         FROM contacts
         WHERE workspace_id = $1 AND brand_id = $2 AND email = $3 LIMIT 1`,
        [workspaceId, brandId, emailClean],
      )
    ).rows[0];
  }

  if (!existingRow && liClean) {
    existingRow = (
      await pool.query<{
        id: string;
        email: string;
        linkedin_url: string;
        deliverability: string;
        seniority_role: string;
        source_provider: string;
        confidence_score: number;
        tenure_status: string;
        verification_notes: string;
        rejected_by_user: boolean;
      }>(
        `SELECT id, email, linkedin_url, deliverability, seniority_role, source_provider,
                COALESCE(confidence_score, 50) AS confidence_score,
                COALESCE(tenure_status, 'UNCONFIRMED') AS tenure_status,
                COALESCE(verification_notes, '') AS verification_notes,
                COALESCE(rejected_by_user, FALSE) AS rejected_by_user
         FROM contacts
         WHERE workspace_id = $1 AND brand_id = $2 AND linkedin_url = $3 LIMIT 1`,
        [workspaceId, brandId, liClean],
      )
    ).rows[0];
  }

  if (!existingRow && isNamedPerson) {
    const nameTokens = fullNameClean
      .toLowerCase()
      .replace(/[^a-z\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 2);
    const firstLast = nameTokens.length >= 2 ? `${nameTokens[0]} ${nameTokens[nameTokens.length - 1]}` : fullNameClean.toLowerCase();
    existingRow = (
      await pool.query<{
        id: string;
        email: string;
        linkedin_url: string;
        deliverability: string;
        seniority_role: string;
        source_provider: string;
        confidence_score: number;
        tenure_status: string;
        verification_notes: string;
        rejected_by_user: boolean;
      }>(
        `SELECT id, email, linkedin_url, deliverability, seniority_role, source_provider,
                COALESCE(confidence_score, 50) AS confidence_score,
                COALESCE(tenure_status, 'UNCONFIRMED') AS tenure_status,
                COALESCE(verification_notes, '') AS verification_notes,
                COALESCE(rejected_by_user, FALSE) AS rejected_by_user
         FROM contacts
         WHERE workspace_id = $1 AND brand_id = $2
           AND (
             LOWER(TRIM(full_name)) = LOWER(TRIM($3))
             OR (
               $4 <> ''
               AND LOWER(regexp_replace(TRIM(full_name), '\\s+[A-Za-z]\\.?\\s+', ' ', 'g')) = $4
             )
           )
         ORDER BY (email <> '') DESC, (linkedin_url <> '') DESC
         LIMIT 1`,
        [workspaceId, brandId, fullNameClean, firstLast],
      )
    ).rows[0];
  }

  if (existingRow) {
    // Never resurrect a contact explicitly rejected by a human operator (unless manual entry re-adds them)
    if (existingRow.rejected_by_user && contact.sourceProvider !== 'MANUAL_ENTRY') {
      return existingRow.id;
    }

    let nextEmail = existingRow.email || emailClean;
    if (emailClean && !existingRow.email) {
      const emailTaken = await pool.query<{ id: string }>(
        'SELECT id FROM contacts WHERE workspace_id = $1 AND brand_id = $2 AND email = $3 AND id <> $4 LIMIT 1',
        [workspaceId, brandId, emailClean, existingRow.id],
      );
      if (emailTaken.rows.length === 0) nextEmail = emailClean;
    }

    let nextLi = existingRow.linkedin_url || liClean;
    if (liClean && !existingRow.linkedin_url) {
      const liTaken = await pool.query<{ id: string }>(
        'SELECT id FROM contacts WHERE workspace_id = $1 AND brand_id = $2 AND linkedin_url = $3 AND id <> $4 LIMIT 1',
        [workspaceId, brandId, liClean, existingRow.id],
      );
      if (liTaken.rows.length === 0) nextLi = liClean;
    }

    const nextDeliverability =
      contact.deliverability === 'DELIVERABLE'
        ? 'DELIVERABLE'
        : contact.deliverability === 'INVALID' || contact.deliverability === 'CS_BLOCKED'
          ? contact.deliverability
          : existingRow.deliverability === 'DELIVERABLE'
            ? 'DELIVERABLE'
            : ['UNCHECKED', 'LINKEDIN_ONLY'].includes(existingRow.deliverability) &&
                ['MX_VALID', 'CATCH_ALL'].includes(contact.deliverability)
              ? contact.deliverability
              : existingRow.deliverability === 'UNCHECKED'
                ? contact.deliverability
                : existingRow.deliverability;

    // Never accidentally promote a generic info@/hello@ inbox into an executive role
    const emailLocal = (nextEmail.split('@')[0] || '').toLowerCase();
    const isHardGenericLocal = GENERIC_NON_PERSON_LOCAL_RE.test(emailLocal);
    const nextRole: SeniorityRole = isHardGenericLocal
      ? 'GENERIC_FALLBACK'
      : contact.seniorityRole !== 'GENERIC_FALLBACK' && contact.seniorityRole !== 'OTHER_IRRELEVANT'
        ? contact.seniorityRole
        : (existingRow.seniority_role as SeniorityRole);

    const mergedProvider =
      contact.sourceProvider && !existingRow.source_provider.includes(contact.sourceProvider)
        ? existingRow.source_provider
          ? `${existingRow.source_provider}+${contact.sourceProvider}`
          : contact.sourceProvider
        : existingRow.source_provider || contact.sourceProvider;

    // Allow confidence to downgrade cleanly when a contact is confirmed departed or email becomes invalid/blocked
    const isNegativeSignal =
      nextTenureIn === 'LIKELY_DEPARTED' ||
      nextDeliverability === 'INVALID' ||
      nextDeliverability === 'CS_BLOCKED';
    const mergedConfidence = isNegativeSignal
      ? Math.min(existingRow.confidence_score || 50, computedConfidence)
      : Math.max(existingRow.confidence_score || 50, computedConfidence);
    const mergedTenure =
      nextTenureIn !== 'UNCONFIRMED'
        ? nextTenureIn
        : (existingRow.tenure_status as 'ACTIVE_CONFIRMED' | 'LIKELY_DEPARTED' | 'UNCONFIRMED') || 'UNCONFIRMED';
    const mergedNotes = nextNotesIn || existingRow.verification_notes || '';

    await pool.query(
      `UPDATE contacts SET
         full_name = CASE WHEN $2 <> '' AND $2 NOT LIKE 'Business Contact%' AND $2 <> 'Decision Maker' AND $2 NOT LIKE 'Wholesale%' AND $2 NOT LIKE 'Storefront%' AND $2 <> 'Executive Contact' AND $2 NOT LIKE 'Operations / Corporate%' THEN $2 ELSE full_name END,
         job_title = COALESCE(NULLIF($3, ''), job_title),
         seniority_role = $4,
         email = $5,
         deliverability = $6,
         linkedin_url = $7,
         source_provider = $8,
         source_url = CASE WHEN source_url = '' AND $9 <> '' THEN $9 ELSE source_url END,
         verified_at = COALESCE($10::timestamptz, verified_at),
         confidence_score = $11,
         tenure_status = $12,
         verification_notes = $13,
         rejected_by_user = CASE WHEN $14 = 'MANUAL_ENTRY' THEN FALSE ELSE rejected_by_user END
       WHERE id = $1`,
      [
        existingRow.id,
        fullNameClean,
        contact.jobTitle || '',
        nextRole,
        nextEmail,
        nextDeliverability,
        nextLi,
        mergedProvider,
        contact.sourceUrl || '',
        verifiedAt,
        mergedConfidence,
        mergedTenure,
        mergedNotes,
        contact.sourceProvider,
      ],
    );
    return existingRow.id;
  }

  const res = await pool.query<{ id: string }>(
    `INSERT INTO contacts (
      workspace_id, brand_id, full_name, job_title, seniority_role,
      email, deliverability, linkedin_url, source_provider, source_url,
      confidence_score, tenure_status, verification_notes, verified_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    RETURNING id`,
    [
      workspaceId,
      brandId,
      fullNameClean,
      contact.jobTitle || '',
      contact.seniorityRole,
      emailClean,
      contact.deliverability,
      liClean,
      contact.sourceProvider,
      contact.sourceUrl || '',
      computedConfidence,
      nextTenureIn,
      nextNotesIn,
      verifiedAt,
    ],
  );
  return res.rows[0].id;
}
