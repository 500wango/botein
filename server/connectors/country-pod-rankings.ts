import type pg from 'pg';
import { getCountryMarket, getMarketsByCodes, type CountryMarketConfig } from '../lib/country-markets.ts';
import { scanCandidates, type DiscoveryBatch } from '../lib/discovery.ts';
import {
  assessLocalBrandOrigin,
  detectCategoriesFromText,
  detectGiantParent,
  detectIndustrialCleaningEntity,
  detectSelfManufacturer,
  detectWholesaleBuyerEntity,
  inferCountryFromCcTld,
  inferMarketCountry,
  isGarbageOrGenericBrandName,
  type LocalOriginStatus,
  upsertBrandEntity,
  upsertSignal,
  upsertSku,
} from '../lib/entity-gate.ts';
import { resolveEntityWebsiteAndLinkedin } from '../lib/entity-resolver.ts';
import { searchSearxng } from '../lib/ssrf.ts';
import {
  callAisaDataForSeo,
  getAisaAmazonCredentials,
  reconcileReservedBudget,
  reserveBudget,
  validateAmazonProductCandidate,
} from './dataforseo.ts';
import { probeStorefrontDomain } from './shopify-probe.ts';

export type RankingChannelSource = 'AMAZON' | 'GOOGLE_SHOPPING' | 'LOCAL_RETAIL';

export interface RawCountryPodListing {
  channel: RankingChannelSource;
  countryCode: string;
  brandRaw: string;
  title: string;
  rank: number;
  asin?: string;
  url: string;
  priceLocal?: number | null;
  currency?: string;
  reviewCount?: number | null;
  boughtPastMonth?: number | null;
  sellerDomain?: string;
}

export interface RankedCountryBrand {
  countryCode: string;
  brandName: string;
  brandKey: string;
  rawRank: number;
  challengerRank: number;
  presenceScore: number;
  isGiant: boolean;
  isSelfMfg: boolean;
  giantParent: string;
  skuCount: number;
  bestShelfRank: number;
  totalReviews: number;
  estMonthlyUnits: number | null;
  avgPriceLocal: number | null;
  currency: string;
  channelSources: RankingChannelSource[];
  topAsin: string;
  topTitle: string;
  evidenceUrls: string[];
  sampleListings: RawCountryPodListing[];
}

const BRAND_PREFIX_STOPWORDS = new Set([
  'laundry', 'detergent', 'pods', 'pacs', 'capsules', 'washing', 'wash', 'liquid', 'eco',
  'natural', 'organic', 'plant', 'bio', 'non', 'free', 'new', 'best', 'pack', 'set', 'lot',
  'waschkapseln', 'waschmittel', 'capsules', 'lessive', 'detersivo', 'cápsulas', 'capsulas',
  'wascapsules', 'wasmiddel', 'kapsułki', 'tvättkapslar', 'vaskekapsler', 'pyykinpesukapselit',
  'pesukapselit', 'pesukapslid', 'prací', 'kapsle', 'pracie', 'kapsuly', 'mosókapszula',
  'kapsule', 'kapsula', 'sabão', 'sabao', 'deterjen',
  'капсулы', 'капсули', 'κάψουλες',
  'çamaşır', 'camasir', 'deterjan', 'kapsül', 'kapsul', 'kapsülü', 'kapsulu',
  'viên', 'vien', 'giặt', 'giat', 'xả', 'xa', 'nước', 'nuoc', 'bột', 'bot',
  'تسوق', 'كبسولات', 'وكبسولات', 'غسيل', 'مسحوق', 'منظف',
  '고농축', '캡슐', '세탁', '세제', '올인원', '실내건조',
  'amazon', 'shop', 'buy', 'glass', 'plastic', 'container', 'storage',
  'all', 'in', 'one', 'ultra', 'super', 'mega', 'value', 'family', 'bulk', 'refill',
]);

const NON_POD_HARDWARE_RE =
  /\b(container|containers|storage\s*box|dispenser|borosilicate|bamboo\s*lid|organizer|caddy|holder|sticker|decal|magnet|novel|paperback|hardcover|kindle|dishwasher\s*(?:machine|appliance|countertop|freestanding)|washing\s+machine(?!\s+(?:cleaner|descaler))|aufbewahrungsbox|vorratsdose|bo[iî]te\s*de\s*rangement|contenitore|organizador)\b|(?:収納ケース|収納ボックス|詰め替えボトル|保存容器|수납함|보관함)/i;

/** Clean a raw brand string or infer a clean brand prefix from a localized laundry pod title. */
export function extractCleanPodBrandName(brandRaw: string, title: string): string {
  const direct = String(brandRaw || '')
    .replace(/^(?:visit\s+the\s+|brand:\s*|marque\s*:\s*|marke\s*:\s*|k[öø]p\s+|kj[øö]p\s+|buy\s+|shop\s+)/i, '')
    .replace(/\s+store$/i, '')
    .replace(/[®™©]+/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  let candidate = direct;
  if (!candidate || candidate.length < 2 || /^(generic|unknown|unbranded|n\/a|none|various)$/i.test(candidate)) {
    const cleanTitle = String(title || '')
      .replace(/^Amazon\.[a-z.]+\s*:\s*/i, '')
      .replace(/^(?:k[öø]p\s+|kj[øö]p\s+|buy\s+|shop\s+|osta\s+|kaufen\s+|acheter\s+|comprar\s+)/i, '')
      .replace(/\s*[-–|]\s*Amazon(?:\.[a-z.]+)?\s*$/i, '')
      .replace(/[【\[（(][^】\]）)]*[】\]）)]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const splitMatch = cleanTitle.split(
      /\s+(?:laundry|detergent|washing|wash|pods?|pacs?|capsules?|sheets?|waschkapseln|waschmittel|lessive|detersivo|c[aá]psulas?|wascapsules?|kapsu[lł]ki|tv[aä]ttkapslar|vaskekapsler|pyykinpesukapselit|pesukapselit|pesukapslid|prac[ií]|pracie|kapsle|kapsuly|mos[oó]kapszul[aá]k?|kapsule|kapsula|sab[aã]o|deterjen|[cç]ama[sş][ıi]r|deterjan|kaps[uü]l[uü]?|капсулы|капсули|κ[αά]ψουλες|vi[eê]n|all[- ]?in[- ]?1|3[- ]?in[- ]?1|4[- ]?in[- ]?1|5[- ]?in[- ]?1|bio|non[- ]?bio|eco|plant|natural|ultra|concentrated|\d)/i,
    )[0];
    candidate = (splitMatch || '').split(/\s+/).slice(0, 3).join(' ').replace(/[,:\-|&/+]+$/, '').trim();
  }

  candidate = candidate.replace(/^[^A-Za-z0-9\u00C0-\u024F\u0370-\u04FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF\u0E00-\u0E7F\u0600-\u06FF]+/, '').trim();
  if (!candidate || candidate.length < 2 || candidate.length > 48) return '';
  if (/^\d/.test(candidate)) return '';

  const lowerWords = candidate.toLowerCase().split(/\s+/);
  if (lowerWords.every((w) => BRAND_PREFIX_STOPWORDS.has(w))) return '';
  if (isGarbageOrGenericBrandName(candidate).isGarbage) return '';
  return candidate;
}

/** Check whether a raw listing is genuinely a laundry pod/capsule consumable (multi-language safe). */
export function isValidLaundryPodListing(listing: RawCountryPodListing): boolean {
  const title = String(listing.title || '').trim();
  if (title.length < 6) return false;
  if (NON_POD_HARDWARE_RE.test(title)) return false;

  if (listing.channel === 'AMAZON' && listing.asin) {
    const v = validateAmazonProductCandidate({ asin: listing.asin, title });
    if (!v) return false;
    return v.category === 'LAUNDRY_PODS';
  }

  const cats = detectCategoriesFromText(title);
  if (cats.includes('LAUNDRY_PODS')) return true;
  // Local-language unambiguous laundry pod/capsule terms (non-English)
  if (
    /\b(waschkapseln|wascapsules?|kapsu[lł]ki|tv[aä]ttkapslar|vaskekapsler|pyykinpesukapselit|pesukapselit|pesukapslid|mos[oó]kapszul[aá]k?|vi[eê]n\s*gi[aặ]t)\b|(?:þvottahylki|skalbimo\s*kapsul|ve[lļ]as\s*kapsulas|κ[αά]ψουλες\s*πλυντηρ|капсулы\s*для\s*стирки|капсули\s*(?:для\s*прання|за\s*пране|за\s*перење)|[cç]ama[sş][ıi]r\s*kaps[uü]l[uü]?|kaps[uü]l\s*deterjan|ジェルボール|洗濯ボール|캡슐세제|세탁캡슐|เจลบอลซักผ้า|แคปซูลซักผ้า|كبسولات\s*غسيل)/i.test(
      title,
    )
  ) {
    return true;
  }
  // English / ambiguous "pods|pacs|capsules|kapsle|kapsul" MUST co-occur with laundry/detergent/wash context (blocks coffee/vape/vitamin pods)
  return (
    /\b(pods?|pacs?|capsules?|kapsle|kapsuly|kapsule|kapsula|kapsul)\b/i.test(title) &&
    /\b(laundry|detergent|wash(?:ing)?|wasch|lessive|detersivo|lavander|roupa|pranie|pradlo|pr[aá]dlo|tv[aä]tt|vask|pesu|mos[oó]|gi[aặ]t|deterjen)\b/i.test(
      title,
    )
  );
}

/**
 * Pure brand-level ranking aggregator & Top 10–50 challenger slicer.
 * Works identically across US and all other 62 countries.
 */
export function aggregateCountryBrandRankings(
  countryCode: string,
  listings: RawCountryPodListing[],
  options: {
    rankMin?: number;
    rankMax?: number;
    strictRawBand?: boolean;
    currency?: string;
  } = {},
): {
  allRanked: RankedCountryBrand[];
  selectedChallengers: RankedCountryBrand[];
  excludedGiants: number;
} {
  const rankMin = options.rankMin ?? 10;
  const rankMax = options.rankMax ?? 50;
  const strictRawBand = options.strictRawBand ?? false;
  const fallbackCurrency = options.currency || getCountryMarket(countryCode)?.currency || 'USD';

  const groups = new Map<
    string,
    {
      displayName: string;
      listings: RawCountryPodListing[];
      channels: Set<RankingChannelSource>;
      urls: Set<string>;
      bestRank: number;
      totalReviews: number;
      totalBought: number;
      prices: number[];
      topAsin: string;
      topTitle: string;
    }
  >();

  const seenListings = new Set<string>();
  for (const item of listings) {
    if (!isValidLaundryPodListing(item)) continue;
    const brandName = extractCleanPodBrandName(item.brandRaw, item.title);
    if (!brandName) continue;
    const key = brandName.toLowerCase().replace(/[^a-z0-9\u00C0-\u024F\u0370-\u04FF\u3040-\u30FF\u4E00-\u9FFF\uAC00-\uD7AF\u0E00-\u0E7F\u0600-\u06FF]/g, '');
    if (key.length < 2) continue;
    const listingId = item.asin?.toUpperCase() || item.url || `${item.channel}:${item.title}`;
    if (seenListings.has(listingId)) continue;
    seenListings.add(listingId);

    let g = groups.get(key);
    if (!g) {
      g = {
        displayName: brandName,
        listings: [],
        channels: new Set(),
        urls: new Set(),
        bestRank: item.rank || 100,
        totalReviews: 0,
        totalBought: 0,
        prices: [],
        topAsin: item.asin || '',
        topTitle: item.title,
      };
      groups.set(key, g);
    }
    // Prefer mixed-case cleaner display name over ALL CAPS
    if (g.displayName === g.displayName.toUpperCase() && brandName !== brandName.toUpperCase()) {
      g.displayName = brandName;
    }
    g.listings.push(item);
    g.channels.add(item.channel);
    if (item.url) g.urls.add(item.url);
    if (item.rank > 0 && item.rank < g.bestRank) {
      g.bestRank = item.rank;
      g.topTitle = item.title;
      if (item.asin) g.topAsin = item.asin;
    }
    if (!g.topAsin && item.asin) g.topAsin = item.asin;
    if (item.reviewCount && item.reviewCount > 0) g.totalReviews += item.reviewCount;
    if (item.boughtPastMonth && item.boughtPastMonth > 0) g.totalBought += item.boughtPastMonth;
    if (item.priceLocal && item.priceLocal > 0) g.prices.push(item.priceLocal);
  }

  const scored: Array<Omit<RankedCountryBrand, 'rawRank' | 'challengerRank'>> = [];
  for (const [brandKey, g] of groups.entries()) {
    const giant = detectGiantParent(g.displayName);
    const selfMfg = detectSelfManufacturer(g.displayName, undefined, g.topTitle);
    const industrial = detectIndustrialCleaningEntity(g.displayName, g.topTitle);
    if (industrial.isIndustrial) continue;
    const skuCount = g.listings.length;
    const demandVolume = g.totalReviews + g.totalBought;
    const presenceScore = Number(
      (
        skuCount * 18 +
        Math.max(0, 105 - g.bestRank) * 1.1 +
        Math.log10(Math.max(1, demandVolume)) * 22 +
        (g.channels.size >= 2 ? 25 : 0)
      ).toFixed(2),
    );
    const avgPriceLocal =
      g.prices.length > 0 ? Number((g.prices.reduce((a, b) => a + b, 0) / g.prices.length).toFixed(2)) : null;

    scored.push({
      countryCode: countryCode.toUpperCase(),
      brandName: g.displayName,
      brandKey,
      presenceScore,
      isGiant: giant.isGiant,
      isSelfMfg: selfMfg.isSelfMfg,
      giantParent: giant.parent,
      skuCount,
      bestShelfRank: g.bestRank,
      totalReviews: g.totalReviews,
      estMonthlyUnits: g.totalBought > 0 ? g.totalBought : null,
      avgPriceLocal,
      currency: g.listings.find((l) => l.currency)?.currency || fallbackCurrency,
      channelSources: [...g.channels],
      topAsin: g.topAsin,
      topTitle: g.topTitle,
      evidenceUrls: [...g.urls].slice(0, 5),
      sampleListings: g.listings.slice(0, 3),
    });
  }

  scored.sort((a, b) => b.presenceScore - a.presenceScore || a.bestShelfRank - b.bestShelfRank);

  let challengerCounter = 0;
  let excludedGiants = 0;
  const allRanked: RankedCountryBrand[] = scored.map((item, idx) => {
    const rawRank = idx + 1;
    let challengerRank = 0;
    if (item.isGiant || item.isSelfMfg) {
      excludedGiants++;
    } else {
      challengerCounter++;
      challengerRank = challengerCounter;
    }
    return {
      ...item,
      rawRank,
      challengerRank,
    };
  });

  const maxChallengerCount = Math.max(1, rankMax - rankMin + 1);
  const selectedChallengers = allRanked.filter((b) => {
    if (b.isGiant || b.isSelfMfg) return false;
    if (strictRawBand) {
      return b.rawRank >= rankMin && b.rawRank <= rankMax;
    }
    // Include brands in rawRank [rankMin..rankMax], plus any strong non-giant local brand that cracked rawRank < rankMin
    return (b.rawRank >= rankMin && b.rawRank <= rankMax) || (b.rawRank < rankMin && b.challengerRank <= maxChallengerCount);
  });

  return { allRanked, selectedChallengers, excludedGiants };
}

function parseBoughtNumber(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return Math.round(raw);
  const m = String(raw || '').match(/(\d+(?:\.\d+)?)\s*([kKmM])?/);
  if (!m) return null;
  const num = Number(m[1]);
  const mult = m[2]?.toLowerCase() === 'k' ? 1000 : m[2]?.toLowerCase() === 'm' ? 1_000_000 : 1;
  return Number.isFinite(num) && num > 0 ? Math.round(num * mult) : null;
}

async function harvestCountryListings(
  pool: pg.Pool,
  workspaceId: string,
  market: CountryMarketConfig,
  errors: string[],
): Promise<RawCountryPodListing[]> {
  const listings: RawCountryPodListing[] = [];
  const creds = await getAisaAmazonCredentials(pool, workspaceId);
  const primaryKw = market.podKeywords[0] || 'laundry detergent pods';

  // Run Channel 1A (Amazon), 1B (Google Shopping), and 1C (Local Retail) concurrently
  await Promise.all([
    // Channel 1A: AIsa DataForSEO Amazon Products Live (for 20 countries with local Amazon)
    (async () => {
      if (!creds || !market.amazonDomain) return;
      if (!(await reserveBudget(pool, workspaceId, 'GLOBAL_COUNTRY_POD_RANKINGS', 0.05))) return;
      let actualSpend = 0;
      try {
        const res = await callAisaDataForSeo<{
          items?: Array<{
            asin?: string;
            title?: string;
            brand?: string;
            price_from?: number;
            currency?: string;
            rating?: { value?: number; votes_count?: number };
            bought_past_month?: string | number;
            rank_absolute?: number;
            url?: string;
          }>;
        }>(creds, 'merchant/amazon/products/live/advanced', [
          {
            keyword: primaryKw,
            location_code: market.dataForSeoLocationCode,
            language_code: market.amazonLanguageCode || 'en_US',
            se_domain: market.amazonDomain,
            depth: 100,
          },
        ]);
        actualSpend = res.cost || 0.03;
        await reconcileReservedBudget(pool, workspaceId, 'GLOBAL_COUNTRY_POD_RANKINGS', 0.05, actualSpend);

        let fallbackRank = 1;
        for (const item of res.data.items || []) {
          if (!item.asin || !item.title) continue;
          listings.push({
            channel: 'AMAZON',
            countryCode: market.code,
            brandRaw: item.brand || '',
            title: item.title,
            rank: item.rank_absolute || fallbackRank++,
            asin: item.asin,
            url: item.url || `https://www.${market.amazonDomain}/dp/${item.asin}`,
            priceLocal: item.price_from ? Number(item.price_from) : null,
            currency: item.currency || market.currency,
            reviewCount: item.rating?.votes_count ? Number(item.rating.votes_count) : null,
            boughtPastMonth: parseBoughtNumber(item.bought_past_month),
          });
        }
      } catch (e) {
        await reconcileReservedBudget(pool, workspaceId, 'GLOBAL_COUNTRY_POD_RANKINGS', 0.05, actualSpend);
        errors.push(`${market.code} Amazon Top-100: ${e instanceof Error ? e.message : String(e)}`);
      }
    })(),

    // Channel 1B: AIsa DataForSEO Google Shopping Live (covers ALL 63 countries)
    (async () => {
      if (!creds) return;
      if (!(await reserveBudget(pool, workspaceId, 'GLOBAL_COUNTRY_POD_RANKINGS', 0.05))) return;
      let actualSpend = 0;
      try {
        const res = await callAisaDataForSeo<{
          items?: Array<{
            title?: string;
            seller?: string;
            domain?: string;
            brand?: string;
            price?: number;
            currency?: string;
            product_rating?: { value?: number; votes_count?: number };
            rank_absolute?: number;
            url?: string;
            shopping_url?: string;
          }>;
        }>(creds, 'merchant/google/products/live/advanced', [
          {
            keyword: primaryKw,
            location_code: market.dataForSeoLocationCode,
            language_code: market.dataForSeoLanguageCode,
            depth: 100,
          },
        ]);
        actualSpend = res.cost || 0.03;
        await reconcileReservedBudget(pool, workspaceId, 'GLOBAL_COUNTRY_POD_RANKINGS', 0.05, actualSpend);

        let fallbackRank = 1;
        for (const item of res.data.items || []) {
          if (!item.title) continue;
          listings.push({
            channel: 'GOOGLE_SHOPPING',
            countryCode: market.code,
            brandRaw: item.brand || '',
            title: item.title,
            rank: item.rank_absolute || fallbackRank++,
            url: item.url || item.shopping_url || '',
            priceLocal: item.price ? Number(item.price) : null,
            currency: item.currency || market.currency,
            reviewCount: item.product_rating?.votes_count ? Number(item.product_rating.votes_count) : null,
            sellerDomain: item.domain || item.seller || '',
          });
        }
      } catch (e) {
        await reconcileReservedBudget(pool, workspaceId, 'GLOBAL_COUNTRY_POD_RANKINGS', 0.05, actualSpend);
        errors.push(`${market.code} Google Shopping: ${e instanceof Error ? e.message : String(e)}`);
      }
    })(),

    // Channel 1C: Free Local Retail & Regional Marketplace Supplement (Coupang/Shopee/Woolworths/Bol/Allegro/Rakuten/Boots etc.)
    (async () => {
      const retailSites = market.localRetailDomains.slice(0, 3);
      if (retailSites.length === 0) return;
      const siteFilter = retailSites.map((d) => `site:${d}`).join(' OR ');
      const queries = [
        `(${siteFilter}) "${primaryKw}"`,
        ...(market.podKeywords[1] ? [`(${siteFilter}) "${market.podKeywords[1]}"`] : []),
      ];
      let localRank = 1;
      for (const q of queries.slice(0, 2)) {
        try {
          const hits = await searchSearxng(q, 10);
          for (const h of hits) {
            listings.push({
              channel: 'LOCAL_RETAIL',
              countryCode: market.code,
              brandRaw: '',
              title: `${h.title}`.slice(0, 220),
              rank: localRank++,
              url: h.url,
              currency: market.currency,
            });
          }
        } catch (e) {
          errors.push(`${market.code} Local Retail: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    })(),
  ]);

  return listings;
}

export async function upsertBrandMarketRanking(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  ranking: RankedCountryBrand,
  localOriginStatus: LocalOriginStatus,
): Promise<void> {
  await pool.query(
    `INSERT INTO brand_market_rankings (
      workspace_id, brand_id, country_code, category,
      raw_rank, challenger_rank, presence_score, sku_count,
      est_monthly_units, avg_price_local, currency,
      channel_sources, local_origin_status, evidence_urls, observed_at
    ) VALUES ($1,$2,$3,'LAUNDRY_PODS',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW())
    ON CONFLICT (workspace_id, brand_id, country_code, category) DO UPDATE SET
      raw_rank = EXCLUDED.raw_rank,
      challenger_rank = EXCLUDED.challenger_rank,
      presence_score = EXCLUDED.presence_score,
      sku_count = EXCLUDED.sku_count,
      est_monthly_units = COALESCE(EXCLUDED.est_monthly_units, brand_market_rankings.est_monthly_units),
      avg_price_local = COALESCE(EXCLUDED.avg_price_local, brand_market_rankings.avg_price_local),
      currency = EXCLUDED.currency,
      channel_sources = EXCLUDED.channel_sources,
      local_origin_status = EXCLUDED.local_origin_status,
      evidence_urls = EXCLUDED.evidence_urls,
      observed_at = NOW()`,
    [
      workspaceId,
      brandId,
      ranking.countryCode,
      ranking.rawRank,
      ranking.challengerRank,
      ranking.presenceScore,
      ranking.skuCount,
      ranking.estMonthlyUnits,
      ranking.avgPriceLocal,
      ranking.currency,
      ranking.channelSources,
      localOriginStatus,
      ranking.evidenceUrls,
    ],
  );
}

export interface GlobalCountryPodSyncOptions {
  countries?: string[];
  rankMin?: number;
  rankMax?: number;
  strictRawBand?: boolean;
  maxBrandsPerCountry?: number;
}

export async function runGlobalCountryPodRankings(
  pool: pg.Pool,
  workspaceId: string,
  options: GlobalCountryPodSyncOptions = {},
) {
  const errors: string[] = [];
  const total: DiscoveryBatch = { brandIds: [], createdIds: [], skipped: 0, filtered: 0, failed: 0, deferred: 0 };
  const perCountrySummary: Record<string, { rawListings: number; rankedBrands: number; qualified: number; excludedGiants: number }> = {};

  // Resolve target countries: explicit request -> connector config -> workspace supported_markets -> US fallback
  let requestedCodes = options.countries?.filter(Boolean) || [];
  let cfgRankMin = options.rankMin;
  let cfgRankMax = options.rankMax;
  let cfgStrictRaw = options.strictRawBand;
  let cfgMaxPerCountry = options.maxBrandsPerCountry;

  const connRow = (
    await pool.query<{ config: Record<string, unknown> }>(
      `SELECT config FROM source_connectors WHERE workspace_id = $1 AND connector_type = 'GLOBAL_COUNTRY_POD_RANKINGS'`,
      [workspaceId],
    )
  ).rows[0];
  const cfg = connRow?.config || {};

  if (requestedCodes.length === 0) {
    const wsRow = (await pool.query<{ supported_markets: string[] }>('SELECT supported_markets FROM workspaces WHERE id = $1', [workspaceId])).rows[0];
    const wsMarkets = wsRow?.supported_markets || [];
    const cfgCountries = Array.isArray(cfg.target_countries) ? (cfg.target_countries as string[]) : [];
    requestedCodes = wsMarkets.length > 0 ? wsMarkets : cfgCountries.length > 0 ? cfgCountries : ['US'];
  }

  const markets = getMarketsByCodes(requestedCodes);
  const rankMin = Math.max(1, Number(cfgRankMin ?? cfg.rank_min ?? 10));
  const rankMax = Math.max(rankMin, Number(cfgRankMax ?? cfg.rank_max ?? 50));
  const strictRawBand = Boolean(cfgStrictRaw ?? cfg.strict_raw_band ?? false);
  const maxBrandsPerCountry = Math.min(45, Math.max(1, Math.floor(Number(cfgMaxPerCountry ?? cfg.max_brands_per_country ?? 12)) || 12));

  let discovered = 0;
  let qualified = 0;
  let excludedGiants = 0;
  let filteredWhiteLabels = 0;

  for (const market of markets) {
    const rawListings = await harvestCountryListings(pool, workspaceId, market, errors);
    const { allRanked, selectedChallengers, excludedGiants: marketGiants } = aggregateCountryBrandRankings(
      market.code,
      rawListings,
      { rankMin, rankMax, strictRawBand, currency: market.currency },
    );

    discovered += allRanked.length;
    excludedGiants += marketGiants;
    if (!rawListings.length) errors.push(`${market.code} 未返回榜单，保留原采集进度`);
    const batch = await scanCandidates(pool, workspaceId, 'GLOBAL_COUNTRY_POD_RANKINGS',
      selectedChallengers, maxBrandsPerCountry, errors,
      cand => ({ key: `${market.code}:${cand.brandKey}`, name: cand.brandName }),
      async (cand) => {
        const resolved = await resolveEntityWebsiteAndLinkedin(cand.brandName, market.localSearchContext, {
          countryCode: market.code,
        });
        const verifiedDomain = resolved.websiteVerified ? resolved.domain : '';
        const verifiedWebsite = resolved.websiteVerified ? resolved.website : '';

        let brandId = '';
        let created = false;
        let storefrontVerified = false;
        let inferredCountry = market.code;
        let icpSegment: 'A1_NATIVE' | 'B_DISTRIBUTOR' = detectWholesaleBuyerEntity(cand.brandName, cand.topTitle).isBuyer
          ? 'B_DISTRIBUTOR'
          : 'A1_NATIVE';

        if (verifiedDomain) {
          const probed = await probeStorefrontDomain(pool, workspaceId, verifiedDomain, {
            discoverySource: 'GLOBAL_COUNTRY_POD_RANKINGS',
            hintBrandName: cand.brandName,
            countryHint: market.code,
          });
          if (probed?.excludedGiant) {
            excludedGiants++;
            return;
          }
          if (probed) {
            if (probed.icpSegment === 'REJECTED') return;
            brandId = probed.brandId;
            created = probed.created;
            storefrontVerified = true;
          }
          // Do not force market.currency onto generic .com domains when assessing local origin
          inferredCountry = inferCountryFromCcTld(verifiedDomain) || inferMarketCountry(verifiedDomain, null);
        }

        const originStatus = assessLocalBrandOrigin({
          brandName: cand.brandName,
          targetCountry: market.code,
          domain: verifiedDomain,
          storefrontVerified,
          inferredCountry,
          channelSources: cand.channelSources,
          snippetText: cand.topTitle,
        });

        // Filter out obvious cross-border Amazon-only gibberish white-label sellers
        if (originStatus === 'CROSS_BORDER_WHITE_LABEL' && cand.channelSources.length === 1 && cand.channelSources[0] === 'AMAZON') {
          filteredWhiteLabels++;
          return;
        }

        if (!brandId) {
          const up = await upsertBrandEntity(pool, workspaceId, {
            canonicalName: cand.brandName,
            domain: verifiedDomain,
            website: verifiedWebsite,
            linkedinUrl: resolved.linkedinUrl,
            hqCountry: market.code,
            icpSegment,
            estimatedMonthlyUnits: cand.estMonthlyUnits,
            amazonStoreUrl: cand.topAsin && market.amazonDomain ? `https://www.${market.amazonDomain}/dp/${cand.topAsin}` : '',
            categories: ['LAUNDRY_PODS'],
            discoverySource: 'GLOBAL_COUNTRY_POD_RANKINGS',
            metadata: {
              market_country: market.code,
              local_origin_status: originStatus,
              website_verified: Boolean(verifiedDomain),
              country_pod_raw_rank: cand.rawRank,
              country_pod_challenger_rank: cand.challengerRank,
            },
          });
          if (['EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'REJECTED'].includes(up.icpSegment)) {
            excludedGiants++;
            return;
          }
          brandId = up.id;
          created = up.created;
        } else {
          await pool.query(
            `UPDATE brands SET
               hq_country = CASE WHEN hq_country IN ('', 'US') AND $2 <> 'US' THEN $2 ELSE hq_country END,
               estimated_monthly_units = GREATEST(COALESCE(estimated_monthly_units, 0), COALESCE($3, 0)),
               metadata = metadata || $4::jsonb,
               updated_at = NOW()
             WHERE id = $1`,
            [
              brandId,
              market.code,
              cand.estMonthlyUnits,
              JSON.stringify({
                market_country: market.code,
                local_origin_status: originStatus,
                country_pod_raw_rank: cand.rawRank,
                country_pod_challenger_rank: cand.challengerRank,
              }),
            ],
          );
        }

        // Persist top sample pod SKU (Amazon or Retail)
        const topSample = cand.sampleListings[0];
        if (topSample) {
          const skuChannel = topSample.channel === 'AMAZON' ? 'AMAZON' : 'RETAIL';
          const skuExternalId =
            topSample.asin || `${market.code}:${topSample.url || topSample.title}`;
          await upsertSku(pool, workspaceId, brandId, {
            channel: skuChannel,
            externalSkuId: skuExternalId,
            category: 'LAUNDRY_PODS',
            title: topSample.title.slice(0, 180),
            priceUsd: market.currency === 'USD' ? topSample.priceLocal ?? null : null,
            bsrRank: topSample.rank,
            reviewCount: topSample.reviewCount ?? null,
            productUrl: topSample.url,
            rawAttributes: {
              country_code: market.code,
              price_local: topSample.priceLocal ?? null,
              currency: market.currency,
              ranking_channel: topSample.channel,
            },
          });
        }

        await upsertBrandMarketRanking(pool, workspaceId, brandId, cand, originStatus);

        const originTagZh =
          originStatus === 'VERIFIED_LOCAL'
            ? '本土品牌已核验'
            : originStatus === 'REGIONAL_BRAND'
              ? '区域活跃品牌'
              : '渠道在售品牌';
        const channelText = cand.channelSources
          .map((c) => (c === 'AMAZON' ? `Amazon ${market.code}` : c === 'GOOGLE_SHOPPING' ? `Google Shopping ${market.code}` : '本土商超/平台'))
          .join(' + ');

        await upsertSignal(pool, workspaceId, brandId, {
          signalType: cand.rawRank <= 50 ? 'LOCAL_MARKET_TOP_50' : 'LOCAL_MARKET_PRESENCE',
          snapshot: true,
          trustTier: 'AGGREGATED_SIGNAL',
          severityScore: originStatus === 'VERIFIED_LOCAL' ? 24 : 21,
          sampleSize: cand.skuCount,
          headline: `${market.flag} ${market.nameZh}洗衣凝珠样本综合排名 #${cand.rawRank}（非巨头第 ${cand.challengerRank} · ${originTagZh}）`,
          summary: `在 ${channelText} 洗衣凝珠样本中命中 ${cand.skuCount} 个在售凝珠 SKU（最佳货架位 #${cand.bestShelfRank}${cand.totalReviews ? `，累计 ${cand.totalReviews.toLocaleString()} 条评价` : ''}），综合排名不代表实际销量或采购意向。`,
          verbatimQuotes: [
            {
              quote: `[${market.code} #${cand.rawRank} / 本土 #${cand.challengerRank}] ${cand.topTitle}`,
              url: cand.evidenceUrls[0] || '',
            },
          ],
          sourceConnectorType: 'GLOBAL_COUNTRY_POD_RANKINGS',
          sourceUrl: cand.evidenceUrls[0] || '',
          dedupKey: `country-pod-rank:${market.code}`,
        });

        return { id: brandId, created };
      });

    total.brandIds.push(...batch.brandIds);
    total.createdIds.push(...batch.createdIds);
    total.skipped += batch.skipped;
    total.failed += batch.failed;
    total.filtered += batch.filtered + marketGiants;
    total.deferred += batch.deferred;
    qualified += batch.brandIds.length;
    perCountrySummary[market.code] = {
      rawListings: rawListings.length,
      rankedBrands: allRanked.length,
      qualified: batch.brandIds.length,
      excludedGiants: marketGiants,
    };
  }

  return {
    countriesProcessed: markets.map((m) => m.code),
    discovered,
    qualified,
    excludedGiants,
    filteredWhiteLabels,
    ...total,
    errors,
    perCountrySummary,
  };
}
