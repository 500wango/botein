import type pg from 'pg';
import { getConfig, unsealSecret, type ProductCategory } from '../config.ts';
import { getCountryMarket } from '../lib/country-markets.ts';
import { scanCandidates } from '../lib/discovery.ts';
import {
  clusterReviewDefects,
  detectCategoriesFromText,
  detectGiantParent,
  detectIndustrialCleaningEntity,
  detectSelfManufacturer,
  isGarbageOrGenericBrandName,
  normalizeCompanyName,
  type ReviewItem,
  upsertBrandEntity,
  upsertSignal,
  upsertSku,
} from '../lib/entity-gate.ts';
import { resolveEntityWebsiteAndLinkedin } from '../lib/entity-resolver.ts';
import { searchSearxng } from '../lib/ssrf.ts';
import { probeStorefrontDomain } from './shopify-probe.ts';

export interface AisaDataForSeoCredentials {
  mode: 'AISA_BEARER' | 'LEGACY_BASIC';
  baseUrl: string;
  apiKey?: string;
  login?: string;
  password?: string;
}

const DEFAULT_AISA_DATAFORSEO_BASE = 'https://api.aisa.one/apis/v1/dataforseo';

/** Resolve AIsa API (DataForSEO proxy) credentials strictly via AISA_API_KEY (DB or .env). */
export async function getAisaAmazonCredentials(
  pool: pg.Pool,
  workspaceId: string,
): Promise<AisaDataForSeoCredentials | null> {
  const cfg = getConfig();
  const row = (
    await pool.query<{ credentials_enc: string; enabled: boolean }>(
      `SELECT credentials_enc, enabled FROM source_connectors
       WHERE workspace_id = $1 AND connector_type = 'DATAFORSEO_AMAZON'`,
      [workspaceId],
    )
  ).rows[0];
  if (row && !row.enabled) return null;

  if (row?.credentials_enc) {
    try {
      const parsed = JSON.parse(unsealSecret(row.credentials_enc)) as {
        api_key?: string;
        apiKey?: string;
        base_url?: string;
        baseUrl?: string;
      };
      const key = (parsed.api_key || parsed.apiKey || '').trim();
      const customBase = (parsed.base_url || parsed.baseUrl || cfg.aisaBaseUrl || DEFAULT_AISA_DATAFORSEO_BASE)
        .trim()
        .replace(/\/+$/, '');
      if (key) {
        return { mode: 'AISA_BEARER', baseUrl: customBase, apiKey: key };
      }
    } catch {
      // fallback to env
    }
  }

  if (cfg.aisaApiKey) {
    return {
      mode: 'AISA_BEARER',
      baseUrl: cfg.aisaBaseUrl || DEFAULT_AISA_DATAFORSEO_BASE,
      apiKey: cfg.aisaApiKey,
    };
  }
  return null;
}

/** Backwards-compatible alias for routes/tests checking Amazon API readiness. */
export const getDataForSeoCredentials = getAisaAmazonCredentials;

/** Build request URL and authorization headers for AIsa DataForSEO proxy (or legacy DataForSEO). */
export function buildAisaDataForSeoRequest(
  creds: AisaDataForSeoCredentials,
  endpointPath: string,
): { url: string; headers: Record<string, string> } {
  const cleanPath = endpointPath.replace(/^\/+/, '');
  const url = `${creds.baseUrl.replace(/\/+$/, '')}/${cleanPath}`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
  };
  if (creds.mode === 'AISA_BEARER' && creds.apiKey) {
    headers.Authorization = `Bearer ${creds.apiKey}`;
  } else if (creds.login && creds.password) {
    headers.Authorization = `Basic ${Buffer.from(`${creds.login}:${creds.password}`).toString('base64')}`;
  }
  return { url, headers };
}

export async function canSpendBudget(pool: pg.Pool, workspaceId: string, estimatedUsd: number): Promise<boolean> {
  const res = await pool.query<{ monthly_api_budget_usd: string; spent_this_month_usd: string }>(
    `UPDATE workspaces
     SET spent_this_month_usd = CASE
           WHEN budget_month <> to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM') THEN 0
           ELSE spent_this_month_usd
         END,
         budget_month = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM')
     WHERE id = $1
     RETURNING monthly_api_budget_usd, spent_this_month_usd`,
    [workspaceId],
  );
  const ws = res.rows[0];
  if (!ws) return false;
  return Number(ws.spent_this_month_usd) + estimatedUsd <= Number(ws.monthly_api_budget_usd);
}

/** Atomically reserve estimated API spend before invoking a paid endpoint (eliminates concurrent overspend races). */
export async function reserveBudget(
  pool: pg.Pool,
  workspaceId: string,
  connectorType: string,
  estimatedUsd: number,
): Promise<boolean> {
  if (estimatedUsd <= 0) return true;
  const res = await pool.query<{ id: string }>(
    `UPDATE workspaces
     SET spent_this_month_usd = (
           CASE
             WHEN budget_month <> to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM') THEN 0
             ELSE spent_this_month_usd
           END
         ) + $2,
         budget_month = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM'),
         updated_at = NOW()
     WHERE id = $1
       AND (
         CASE
           WHEN budget_month <> to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM') THEN 0
           ELSE spent_this_month_usd
         END
       ) + $2 <= monthly_api_budget_usd
     RETURNING id`,
    [workspaceId, estimatedUsd],
  );
  if (res.rows.length === 0) return false;
  await pool.query(
    `UPDATE source_connectors
     SET stats = jsonb_set(stats, '{spent_usd}', to_jsonb(GREATEST(0, COALESCE((stats->>'spent_usd')::numeric, 0) + $3)))
     WHERE workspace_id = $1 AND connector_type = $2`,
    [workspaceId, connectorType, estimatedUsd],
  );
  return true;
}

/** Reconcile a prior reservation against actual spend (pass actualUsd = 0 to refund failed calls). */
export async function reconcileReservedBudget(
  pool: pg.Pool,
  workspaceId: string,
  connectorType: string,
  reservedUsd: number,
  actualUsd: number,
): Promise<void> {
  const delta = Number((actualUsd - reservedUsd).toFixed(4));
  if (delta === 0) return;
  await pool.query(
    `UPDATE workspaces
     SET spent_this_month_usd = GREATEST(0, spent_this_month_usd + $2),
         updated_at = NOW()
     WHERE id = $1`,
    [workspaceId, delta],
  );
  await pool.query(
    `UPDATE source_connectors
     SET stats = jsonb_set(stats, '{spent_usd}', to_jsonb(GREATEST(0, COALESCE((stats->>'spent_usd')::numeric, 0) + $3)))
     WHERE workspace_id = $1 AND connector_type = $2`,
    [workspaceId, connectorType, delta],
  );
}

export async function recordApiSpend(pool: pg.Pool, workspaceId: string, connectorType: string, usd: number): Promise<void> {
  if (!usd || usd <= 0) return;
  await pool.query(
    `UPDATE workspaces
     SET spent_this_month_usd = CASE
           WHEN budget_month <> to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM') THEN $2
           ELSE spent_this_month_usd + $2
         END,
         budget_month = to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM'),
         updated_at = NOW()
     WHERE id = $1`,
    [workspaceId, usd],
  );
  await pool.query(
    `UPDATE source_connectors
     SET stats = jsonb_set(stats, '{spent_usd}', to_jsonb(COALESCE((stats->>'spent_usd')::numeric, 0) + $3))
     WHERE workspace_id = $1 AND connector_type = $2`,
    [workspaceId, connectorType, usd],
  );
}

export async function callAisaDataForSeo<T>(
  creds: AisaDataForSeoCredentials,
  path: string,
  payload: unknown[],
): Promise<{ cost: number; data: T }> {
  const { url, headers } = buildAisaDataForSeoRequest(creds, path);
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(25_000),
  });
  if (!res.ok) {
    throw new Error(`AIsa/DataForSEO HTTP ${res.status}`);
  }
  const json = (await res.json()) as {
    status_code?: number;
    status_message?: string;
    cost?: number;
    tasks?: Array<{ status_code?: number; status_message?: string; result?: T[] }>;
    data?: T;
  };
  if (json.status_code && json.status_code >= 40000) {
    throw new Error(`AIsa/DataForSEO error ${json.status_code}: ${json.status_message || 'unknown'}`);
  }
  const task0 = json.tasks?.[0];
  if (task0?.status_code && task0.status_code >= 40000) {
    throw new Error(`AIsa/DataForSEO task error ${task0.status_code}: ${task0.status_message || 'unknown'}`);
  }
  return {
    cost: Number(json.cost || 0),
    data: (task0?.result?.[0] ?? json.data ?? {}) as T,
  };
}

function parseMonthlyBought(text: string): { badge: string; estUnits: number | null } {
  const m = String(text || '').match(/(\d+(?:\.\d+)?)\s*([kKmM])?\+?\s*bought\s*in\s*past\s*month/i);
  if (!m) return { badge: '', estUnits: null };
  const num = Number(m[1]);
  const mult = m[2]?.toLowerCase() === 'k' ? 1000 : m[2]?.toLowerCase() === 'm' ? 1_000_000 : 1;
  return { badge: m[0], estUnits: Math.round(num * mult) };
}

export interface ValidatedAmazonProduct {
  asin: string;
  title: string;
  category: ProductCategory | 'ADJACENT_HOME_CARE';
}

const AMAZON_NON_CONSUMABLE_RE =
  /\b(novel|paperback|hardcover|kindle\s+edition|audiobook|amazon\s+music|soundtrack|album|vinyl|blu-?ray|confessions\s+of|illustrated\s+edition|container|containers|storage\s*box|dispenser\s*set|borosilicate|bamboo\s*lids?|canister|caddy|holder|organizer|sticker|stickers|decal|decals|magnet|place\s*settings?|countertop\s*dishwasher|freestanding\b.*\bdishwasher|built-?in\s*dishwasher|air\s*compressor|decibel\s*meter|sound\s*level\s*meter|cabin\s*air\s*filter|planter|flower\s*pot|dinner\s*napkins?|ceramic\s*dinnerware|plates?\s*and\s*bowls?|floating\s*wall\s*desk|coffee\s*mug|\bmug\b|smelling\s*salt|swim\s*diaper|cloth\s*diaper|dental\s*(?:care|water)|cuidado\s*dental|deodorant|eau\s*de\s*parfum|travel\s*size\s*perfume|roll-?on\s*glass\s*bottle|aufbewahrungsbox|vorratsdose|spender|bo[iî]te\s*de\s*rangement|contenitore|organizador|caja\s*de\s*almacenamiento|geschirrsp[uü]ler\s*freistehend|lave-?vaisselle\s*pose\s*libre)\b|(?:収納ケース|収納ボックス|詰め替えボトル|保存容器|食洗機本体|洗濯機本体|수납함|보관함)/i;

const AMAZON_ADJACENT_HOME_CARE_RE =
  /\b(laundry\s*(?:detergent|soap|wash|liquid|powder|softener|strips?)|fabric\s*(?:softener|conditioner|refresher)|dish\s*(?:soap|wash|washing)|dishwasher\s*(?:cleaner|detergent|gel|powder|degreaser)|washing\s*machine\s*(?:cleaner|descaler)|oxygen\s*whitener|stain\s*(?:remover|soap|stick)|multi-?purpose\s*cleaner|all-?purpose\s*clean(?:ing|er)?|surface\s*cleaner|floor\s*cleaning\s*solution|hand\s*soap\s*refill|linen\s*spray|room\s*spray|diffuser\s*oil|fragrance\s*oil|waschmittel|weichsp[uü]ler|lessive|adoucissant|detersivo\s*lavatrice|detergente\s*(?:l[ií]quido|ropa|lavadora)|wasmiddel|p[lł]yn\s*do\s*prania|tv[aä]ttmedel|sab[aã]o\s*l[ií]quido)\b|(?:[cç]ama[sş][ıi]r\s*deterjan[ıi]?|yumu[sş]at[ıi]c[ıi]|洗濯洗剤|柔軟剤|세탁세제|섬유유연제|น้ำยาซักผ้า|nước\s*giặt)/i;

const GENERIC_BRAND_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'home', 'clean', 'cleaning', 'laundry', 'wash', 'pods', 'pod',
  'sheets', 'sheet', 'natural', 'organic', 'eco', 'dish', 'dishwasher', 'scent', 'brand',
  'brands', 'products', 'essentials', 'care', 'labs', 'lab', 'studio', 'club', 'buy', 'glass',
]);

const KNOWN_THIRD_PARTY_PREFIX_RE =
  /^(?:amazon\s+basics|finish\s+quantum|finish\b|tide\b|gain\b|downy\b|woolite\b|febreze\b|seventh\s+generation|diversey\b|dr\.?\s*beckmann|tru\s+earth|sheets\s+laundry\s+club|dirty\s+labs|puracy\b|biokleen\b|dropps\b|cleanboss\b)/i;

function doesAmazonTitleMatchBrand(cleanTitle: string, expectedBrandName: string): boolean {
  const cleanedBrand = expectedBrandName
    .replace(/\b(llc|inc\.?|ltd\.?|corp\.?|corporation|company|co\.?|usa?|bst)\b/gi, ' ')
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9\s]+/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleanedBrand.length < 3) return false;

  const titleNoApos = cleanTitle.replace(/['’]/g, '');
  const titleAlnum = titleNoApos.toLowerCase().replace(/[^a-z0-9]/g, '');
  const brandAlnum = cleanedBrand.toLowerCase().replace(/[^a-z0-9]/g, '');

  // Block obvious competitor/giant brand prefixes when our target brand is NOT that brand
  const prefixMatch = titleNoApos.match(KNOWN_THIRD_PARTY_PREFIX_RE);
  if (prefixMatch) {
    const prefixAlnum = prefixMatch[0].toLowerCase().replace(/[^a-z0-9]/g, '');
    if (!brandAlnum.includes(prefixAlnum) && !prefixAlnum.includes(brandAlnum)) {
      return false;
    }
  }
  const giantCheck = detectGiantParent(cleanTitle.slice(0, 48));
  if (giantCheck.isGiant && !detectGiantParent(expectedBrandName).isGiant) {
    return false;
  }

  // Exact contiguous brand match (e.g. "Tru Earth", "Branch Basics", "Dirty Labs", "Mollys Suds")
  if (brandAlnum.length >= 4 && titleAlnum.includes(brandAlnum)) {
    return true;
  }

  // Distinctive whole-word token matching (for e.g. "Heritage Park Laundry Essentials" -> "Heritage Park")
  const tokens = cleanedBrand
    .toLowerCase()
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !GENERIC_BRAND_STOPWORDS.has(w));
  if (tokens.length === 0) return false;

  const titleLower = titleNoApos.toLowerCase();
  const matchedTokens = tokens.filter((tok) => new RegExp(`\\b${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(titleLower));
  if (tokens.length === 1) return matchedTokens.length === 1;
  return matchedTokens.length >= Math.min(2, tokens.length);
}

/**
 * Strict Amazon SKU gate:
 * - Rejects ISBN-10 books (`6258829333`, `0143108425`), music, storage jars/containers, dishwasher appliances, mugs, planters, etc.
 * - Requires genuine laundry/dish/home-care consumable relevance in the product title itself.
 * - Never blindly stamps `LAUNDRY_PODS` onto liquid detergent / dish soap / unrelated items.
 * - When `expectedBrandName` is given, enforces brand ownership in the product title so competitor/random ASINs cannot attach.
 */
export function validateAmazonProductCandidate(input: {
  asin: string;
  title: string;
  expectedBrandName?: string;
}): ValidatedAmazonProduct | null {
  const asin = String(input.asin || '').trim().toUpperCase();
  // Real Amazon consumer product ASINs start with B0/B...; 10-digit numeric IDs are ISBN-10 books
  if (!/^B[A-Z0-9]{9}$/.test(asin)) return null;

  const cleanTitle = String(input.title || '')
    .replace(/^Amazon\.[a-z.]+\s*:\s*/i, '')
    .replace(/\s*[-–|]\s*Amazon(?:\.[a-z.]+)?\s*$/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleanTitle.length < 6 || /^amazon(?:\.[a-z.]+)?$/i.test(cleanTitle)) return null;

  if (AMAZON_NON_CONSUMABLE_RE.test(cleanTitle)) return null;
  if (/\bwashing\s+machine(?!\s+(?:cleaner|descaler|tablet))/i.test(cleanTitle)) return null;

  if (input.expectedBrandName && !doesAmazonTitleMatchBrand(cleanTitle, input.expectedBrandName)) {
    return null;
  }

  const coreCats = detectCategoriesFromText(cleanTitle);
  if (coreCats.length > 0) {
    return { asin, title: cleanTitle.slice(0, 180), category: coreCats[0] };
  }
  if (AMAZON_ADJACENT_HOME_CARE_RE.test(cleanTitle)) {
    return { asin, title: cleanTitle.slice(0, 180), category: 'ADJACENT_HOME_CARE' };
  }
  return null;
}

/** Extract reviews from either Amazon Reviews endpoint or ASIN endpoint (`top_local_reviews` / `top_global_reviews`). */
export function extractReviewsFromAisaPayload(
  payload: {
    items?: Array<{
      rating?: { value?: number };
      review_text?: string;
      title?: string;
      url?: string;
      publication_date?: string;
      top_local_reviews?: Array<{ rating?: { value?: number }; review_text?: string; title?: string; url?: string; publication_date?: string }>;
      top_global_reviews?: Array<{ rating?: { value?: number }; review_text?: string; title?: string; url?: string; publication_date?: string }>;
    }>;
  },
  fallbackUrl: string,
): ReviewItem[] {
  const out: ReviewItem[] = [];
  for (const item of payload.items || []) {
    if (item.review_text || item.title) {
      const txt = `${item.title || ''} ${item.review_text || ''}`.trim();
      if (txt.length > 10) {
        out.push({
          rating: Number(item.rating?.value ?? 2),
          text: txt,
          url: item.url || fallbackUrl,
          date: item.publication_date,
        });
      }
    }
    for (const nested of [...(item.top_local_reviews || []), ...(item.top_global_reviews || [])]) {
      const txt = `${nested.title || ''} ${nested.review_text || ''}`.trim();
      if (txt.length > 10) {
        out.push({
          rating: Number(nested.rating?.value ?? 3),
          text: txt,
          url: nested.url || fallbackUrl,
          date: nested.publication_date,
        });
      }
    }
  }
  return out;
}

export async function enrichBrandAmazonReviews(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  brandName: string,
  asinOverride?: string,
  countryCode = 'US',
): Promise<{ mode: 'AISA_DATAFORSEO' | 'PUBLIC_SERP'; reviewsParsed: number; signalsCreated: number; amazonUrl: string }> {
  const market = getCountryMarket(countryCode) || getCountryMarket('US')!;
  // Signal fingerprints are hashes. Scope the actual review evidence by market and optional ASIN.
  const fresh = await pool.query(
    `SELECT 1 FROM commercial_signals s
     JOIN brand_skus sku ON sku.id = s.sku_id AND sku.brand_id = s.brand_id AND sku.workspace_id = s.workspace_id
     WHERE s.workspace_id = $1 AND s.brand_id = $2 AND s.source_connector_type = 'DATAFORSEO_AMAZON'
       AND s.trust_tier = 'AGGREGATED_SIGNAL' AND sku.channel = 'AMAZON'
       AND ($4 = '' OR sku.external_sku_id = $4)
       AND s.fingerprint = encode(digest(s.brand_id::text || ':' || s.signal_type || ':amz-rev:' || $3 || ':' ||
             sku.external_sku_id || ':' || s.signal_type, 'sha256'), 'hex')
       AND s.observed_at > NOW() - INTERVAL '14 days' LIMIT 1`,
    [workspaceId, brandId, market.code, asinOverride || ''],
  );
  if (fresh.rowCount) {
    return { mode: 'AISA_DATAFORSEO', reviewsParsed: 0, signalsCreated: 0, amazonUrl: '' };
  }

  const creds = await getAisaAmazonCredentials(pool, workspaceId);
  const amzDomain = market.amazonDomain || 'amazon.com';
  const amzLoc = market.amazonDomain ? market.dataForSeoLocationCode : 2840;
  const amzLang = market.amazonLanguageCode || 'en_US';
  const primaryPodKw = market.podKeywords[0] || 'laundry detergent pods';

  if (creds && (await reserveBudget(pool, workspaceId, 'DATAFORSEO_AMAZON', 0.05))) {
    let actualSpend = 0;
    try {
      let targetAsin = asinOverride || '';
      let bsrRank: number | null = null;
      let boughtBadge = '';
      let estUnits: number | null = null;
      let productTitle = '';
      let priceUsd: number | null = null;
      let productUrl = targetAsin ? `https://www.${amzDomain}/dp/${targetAsin}` : '';

      if (!targetAsin) {
        const searchRes = await callAisaDataForSeo<{
          items?: Array<{
            asin?: string;
            title?: string;
            price_from?: number;
            rating?: { value?: number; votes_count?: number };
            bought_past_month?: string | number;
            rank_absolute?: number;
            url?: string;
          }>;
        }>(creds, 'merchant/amazon/products/live/advanced', [
          {
            keyword: market.code === 'US' ? `${brandName} laundry pods` : `${brandName} ${primaryPodKw}`,
            location_code: amzLoc,
            language_code: amzLang,
            se_domain: amzDomain,
            depth: 10,
          },
        ]);
        actualSpend += searchRes.cost || 0.02;

        let validatedMatch: ValidatedAmazonProduct | null = null;
        const match = (searchRes.data.items || []).find((i) => {
          if (!i.asin || !i.title) return false;
          const v = validateAmazonProductCandidate({ asin: i.asin, title: i.title, expectedBrandName: brandName });
          if (v) {
            validatedMatch = v;
            return true;
          }
          return false;
        });
        if (match?.asin && validatedMatch) {
          const vm = validatedMatch as ValidatedAmazonProduct;
          targetAsin = vm.asin;
          productTitle = vm.title;
          priceUsd = match.price_from ? Number(match.price_from) : null;
          bsrRank = match.rank_absolute || null;
          productUrl = match.url || `https://www.${amzDomain}/dp/${targetAsin}`;
          if (typeof match.bought_past_month === 'number') {
            estUnits = match.bought_past_month;
            boughtBadge = `${match.bought_past_month}+ bought in past month`;
          } else if (typeof match.bought_past_month === 'string') {
            const parsed = parseMonthlyBought(match.bought_past_month);
            boughtBadge = parsed.badge || match.bought_past_month;
            estUnits = parsed.estUnits;
          }
        }
      }

      if (targetAsin) {
        const validated = productTitle
          ? validateAmazonProductCandidate({ asin: targetAsin, title: productTitle })
          : null;
        const coreCats = detectCategoriesFromText(productTitle || '');
        const skuId = await upsertSku(pool, workspaceId, brandId, {
          channel: 'AMAZON',
          externalSkuId: targetAsin,
          category: validated?.category || coreCats[0] || 'ADJACENT_HOME_CARE',
          title: validated?.title || productTitle || `${brandName} Amazon ASIN ${targetAsin}`,
          priceUsd,
          monthlyBoughtBadge: boughtBadge,
          bsrRank,
          productUrl,
        });

        if (estUnits) {
          await pool.query(
            `UPDATE brands SET
              estimated_monthly_units = GREATEST(COALESCE(estimated_monthly_units, 0), $2),
              amazon_store_url = COALESCE(NULLIF(amazon_store_url, ''), $3),
              updated_at = NOW()
             WHERE id = $1`,
            [brandId, estUnits, productUrl],
          );
        }

        // Pull critical reviews via AIsa DataForSEO Amazon Reviews, falling back to ASIN endpoint (`top_local_reviews`)
        let reviews: ReviewItem[] = [];
        try {
          const revRes = await callAisaDataForSeo<{
            items?: Array<{ rating?: { value?: number }; review_text?: string; title?: string; url?: string; publication_date?: string }>;
          }>(creds, 'merchant/amazon/reviews/live/advanced', [
            {
              asin: targetAsin,
              location_code: amzLoc,
              language_code: amzLang,
              se_domain: amzDomain,
              depth: 60,
              filter_by_star: 'critical',
              sort_by: 'recent',
            },
          ]);
          actualSpend += revRes.cost || 0.03;
          reviews = extractReviewsFromAisaPayload(revRes.data, productUrl);
        } catch {
          // Dedicated reviews endpoint may be temporarily paused upstream; fall back cleanly to ASIN endpoint
        }

        if (reviews.length === 0) {
          try {
            const asinRes = await callAisaDataForSeo<{
              items?: Array<{
                top_local_reviews?: Array<{ rating?: { value?: number }; review_text?: string; title?: string; url?: string; publication_date?: string }>;
                top_global_reviews?: Array<{ rating?: { value?: number }; review_text?: string; title?: string; url?: string; publication_date?: string }>;
              }>;
            }>(creds, 'merchant/amazon/asin/live/advanced', [
              {
                asin: targetAsin,
                location_code: amzLoc,
                language_code: amzLang,
                se_domain: amzDomain,
              },
            ]);
            actualSpend += asinRes.cost || 0.02;
            reviews = extractReviewsFromAisaPayload(asinRes.data, productUrl);
          } catch {
            // graceful fallback
          }
        }

        await reconcileReservedBudget(pool, workspaceId, 'DATAFORSEO_AMAZON', 0.05, actualSpend);

        const clusters = clusterReviewDefects(reviews);
        for (const c of clusters) {
          await upsertSignal(pool, workspaceId, brandId, {
            skuId,
            signalType: c.signalType,
            trustTier: 'AGGREGATED_SIGNAL',
            severityScore: c.severityScore,
            sampleSize: c.sampleSize,
            headline: `Amazon ${market.code} (${targetAsin}) ${c.headline}`,
            summary: c.quotes[0]?.quote || c.headline,
            verbatimQuotes: c.quotes,
            sourceConnectorType: 'DATAFORSEO_AMAZON',
            sourceUrl: productUrl,
            dedupKey: `amz-rev:${market.code}:${targetAsin}:${c.signalType}`,
          });
        }
        return {
          mode: 'AISA_DATAFORSEO',
          reviewsParsed: reviews.length,
          signalsCreated: clusters.length,
          amazonUrl: productUrl,
        };
      }
      await reconcileReservedBudget(pool, workspaceId, 'DATAFORSEO_AMAZON', 0.05, actualSpend);
    } catch {
      await reconcileReservedBudget(pool, workspaceId, 'DATAFORSEO_AMAZON', 0.05, actualSpend);
      // fall through cleanly to free public SERP check
    }
  }

  // Free public Amazon SERP check via unified search (strict ASIN + cleaning relevance + brand ownership gate)
  let amazonUrl = asinOverride ? `https://www.${amzDomain}/dp/${asinOverride}` : '';
  try {
    const query = asinOverride
      ? `site:${amzDomain} "${asinOverride}"`
      : `site:${amzDomain}/dp "${brandName}" (${primaryPodKw} OR laundry OR detergent OR pods)`;
    const hits = await searchSearxng(query, 8);
    for (const hit of hits) {
      const asin = asinOverride || hit.url.match(/\/dp\/([A-Z0-9]{10})/i)?.[1];
      if (!asin) continue;
      const validated = validateAmazonProductCandidate({
        asin,
        title: hit.title,
        expectedBrandName: asinOverride ? undefined : brandName,
      });
      if (!validated) continue;
      amazonUrl = `https://www.${amzDomain}/dp/${validated.asin}`;
      const snippet = `${hit.title} ${hit.content}`;
      const { badge, estUnits } = parseMonthlyBought(snippet);
      await upsertSku(pool, workspaceId, brandId, {
        channel: 'AMAZON',
        externalSkuId: validated.asin,
        category: validated.category,
        title: validated.title,
        monthlyBoughtBadge: badge,
        productUrl: amazonUrl,
      });
      await pool.query(
        `UPDATE brands SET
          amazon_store_url = COALESCE(NULLIF(amazon_store_url,''), $2),
          estimated_monthly_units = COALESCE(estimated_monthly_units, $3),
          updated_at = NOW()
         WHERE id = $1`,
        [brandId, amazonUrl, estUnits],
      );
      break;
    }
  } catch {
    // best-effort Amazon SERP link
  }

  return { mode: 'PUBLIC_SERP', reviewsParsed: 0, signalsCreated: 0, amazonUrl };
}

export async function runDataForSeoAmazonRadar(
  pool: pg.Pool,
  workspaceId: string,
  maxKeywords = 3,
) {
  const creds = await getAisaAmazonCredentials(pool, workspaceId);
  if (!creds) {
    return {
      mode: 'SKIPPED_NO_CREDENTIALS',
      discovered: 0,
      qualified: 0,
      excludedGiants: 0,
      brandIds: [], createdIds: [], skipped: 0, filtered: 0, failed: 0, deferred: 0,
      errors: ['未配置 AIsa API Key；Amazon BSR 榜单与近90天差评自动抓取已优雅跳过（可在数据源配置 AISA_API_KEY）。'],
    };
  }

  const keywords: Array<{ q: string; cat: ProductCategory }> = [
    { q: 'laundry detergent pods plant based', cat: 'LAUNDRY_PODS' },
    { q: 'dishwasher detergent pods eco friendly', cat: 'DISHWASHER_TABLETS' },
    { q: 'in wash scent booster beads luxury', cat: 'SCENT_BOOSTERS' },
  ];

  let discovered = 0;
  let excludedGiants = 0;
  const errors: string[] = [];

  const uniqueCandidates = new Map<
    string,
    {
      brandName: string;
      asin: string;
      title: string;
      estUnits: number | null;
      url: string;
      cat: ProductCategory;
    }
  >();

  for (const kw of keywords.slice(0, maxKeywords)) {
    if (!(await reserveBudget(pool, workspaceId, 'DATAFORSEO_AMAZON', 0.04))) {
      errors.push('已触发工作区月度 API 预算上限，停止后续付费 Amazon 请求。');
      break;
    }
    try {
      const res = await callAisaDataForSeo<{
        items?: Array<{
          asin?: string;
          title?: string;
          brand?: string;
          price_from?: number;
          rating?: { value?: number; votes_count?: number };
          bought_past_month?: string | number;
          rank_absolute?: number;
          url?: string;
        }>;
      }>(creds, 'merchant/amazon/products/live/advanced', [
        { keyword: kw.q, location_code: 2840, language_code: 'en_US', depth: 30 },
      ]);
      await reconcileReservedBudget(pool, workspaceId, 'DATAFORSEO_AMAZON', 0.04, res.cost || 0.03);

      for (const item of res.data.items || []) {
        if (!item.asin || !item.title) continue;
        const validated = validateAmazonProductCandidate({ asin: item.asin, title: item.title, expectedBrandName: item.brand });
        if (!validated || validated.category !== kw.cat) continue;
        const rank = item.rank_absolute || 20;
        if (rank > 250) continue;
        const brandName = (item.brand || item.title.split(/\s+/)[0] || '').trim();
        if (!brandName || brandName.length < 2 || /^\d/.test(brandName)) continue;
        if (isGarbageOrGenericBrandName(brandName).isGarbage) continue;

        const normKey = normalizeCompanyName(brandName);
        if (!normKey || uniqueCandidates.has(normKey)) continue;

        discovered++;
        const giant = detectGiantParent(brandName);
        const selfMfg = detectSelfManufacturer(brandName, undefined, item.title);
        const industrial = detectIndustrialCleaningEntity(brandName, item.title);
        if (giant.isGiant || selfMfg.isSelfMfg || industrial.isIndustrial) {
          excludedGiants++;
          continue;
        }

        const estUnits =
          typeof item.bought_past_month === 'number'
            ? item.bought_past_month
            : parseMonthlyBought(String(item.bought_past_month || '')).estUnits;

        if (estUnits !== null && estUnits < 200) continue;

        uniqueCandidates.set(normKey, {
          brandName,
          asin: validated.asin,
          title: validated.title,
          estUnits,
          url: item.url || `https://www.amazon.com/dp/${item.asin}`,
          cat: kw.cat,
        });
      }
    } catch (e) {
      await reconcileReservedBudget(pool, workspaceId, 'DATAFORSEO_AMAZON', 0.04, 0);
      errors.push(`${kw.q}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const batch = await scanCandidates(pool, workspaceId, 'DATAFORSEO_AMAZON',
    [...uniqueCandidates.values()], uniqueCandidates.size, errors,
    cand => ({ key: cand.asin, name: cand.brandName }), async cand => {
      const links = await resolveEntityWebsiteAndLinkedin(cand.brandName, 'laundry home care');
      let probed = null;
      if (links.domain) {
        probed = await probeStorefrontDomain(pool, workspaceId, links.domain, {
          discoverySource: 'DATAFORSEO_AMAZON',
          hintBrandName: cand.brandName,
        });
        if (probed?.excludedGiant) {
          excludedGiants++;
          return;
        }
      }

      const brand = await upsertBrandEntity(pool, workspaceId, {
        canonicalName: cand.brandName,
        domain: links.domain,
        website: links.website,
        linkedinUrl: links.linkedinUrl,
        hqCountry: 'US',
        icpSegment: 'A1_NATIVE',
        estimatedMonthlyUnits: cand.estUnits,
        amazonStoreUrl: cand.url,
        categories: [cand.cat],
        discoverySource: 'DATAFORSEO_AMAZON',
      });

      if (['EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'REJECTED'].includes(brand.icpSegment)) {
        excludedGiants++;
        return;
      }

      const created = brand.created || !!probed?.created;
      if (created) await enrichBrandAmazonReviews(pool, workspaceId, brand.id, cand.brandName, cand.asin);
      await upsertSku(pool, workspaceId, brand.id, {
        channel: 'AMAZON', externalSkuId: cand.asin, category: cand.cat, title: cand.title, productUrl: cand.url,
      });
      return { id: brand.id, created };
    });

  batch.filtered += discovered - uniqueCandidates.size;
  return { ...batch, mode: 'AISA_DATAFORSEO', discovered, qualified: batch.brandIds.length, excludedGiants, errors };
}
