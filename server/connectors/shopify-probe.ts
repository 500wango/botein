import type pg from 'pg';
import type { ProductCategory } from '../config.ts';
import {
  BrandIdentityConflict,
  classifyEmailAddress,
  clusterReviewDefects,
  detectAdjacentHomeScentSignal,
  detectCategoriesFromText,
  detectGiantParent,
  detectSelfManufacturer,
  extractSourcingRequest,
  inferCountryFromCcTld,
  inferMarketCountry,
  isNonBrandDirectoryHost,
  normalizeCompanyName,
  normalizeDomain,
  parsePackCountAndUnitPrice,
  type ReviewItem,
  upsertBrandEntity,
  upsertContact,
  upsertSignal,
  upsertSku,
} from '../lib/entity-gate.ts';
import { detectBlockedOrThinHtml, isBrowserFetchEnabled, safeBrowserRender } from '../lib/browser-fetch.ts';
import { scanCandidates } from '../lib/discovery.ts';
import { auditStoredCompanyLinkedinUrl } from '../lib/entity-resolver.ts';
import { extractHtmlMetadata, htmlToText, safePublicFetch, searchSearxng, type HtmlMetadata } from '../lib/ssrf.ts';

interface ShopifyProduct {
  id: number | string;
  title: string;
  handle: string;
  vendor?: string;
  body_html?: string;
  product_type?: string;
  tags?: string[] | string;
  variants?: Array<{
    id: number | string;
    title?: string;
    price?: string | number;
    available?: boolean;
  }>;
}

export interface ProbeStorefrontOutcome {
  brandId: string;
  created: boolean;
  domain: string;
  brandName: string;
  icpSegment: string;
  skusUpserted: number;
  signalsUpserted: number;
  contactsFound: number;
  excludedGiant: boolean;
  usedBrowserFallback?: boolean;
}

/** Pure extractor converting Schema.org JSON-LD Product nodes (including @graph) into storefront SKU items. */
export function extractJsonLdProducts(
  jsonLdObjects: Array<Record<string, unknown>>,
  baseOrigin: string,
): ShopifyProduct[] {
  const nodes: Array<Record<string, unknown>> = [];
  for (const obj of jsonLdObjects || []) {
    if (!obj || typeof obj !== 'object') continue;
    if (Array.isArray(obj['@graph'])) {
      for (const item of obj['@graph']) {
        if (item && typeof item === 'object') nodes.push(item as Record<string, unknown>);
      }
    } else {
      nodes.push(obj);
    }
  }

  const out: ShopifyProduct[] = [];
  const seen = new Set<string>();
  for (const n of nodes) {
    const rawType = n['@type'];
    const types = Array.isArray(rawType) ? rawType.map(String) : [String(rawType || '')];
    if (!types.some((t) => /^product$/i.test(t))) continue;

    const title = String(n.name || '').trim();
    if (!title || title.length < 3) continue;
    const key = title.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);

    const offersRaw = n.offers;
    const offerList = Array.isArray(offersRaw)
      ? (offersRaw.filter((o) => o && typeof o === 'object') as Array<Record<string, unknown>>)
      : offersRaw && typeof offersRaw === 'object'
        ? [offersRaw as Record<string, unknown>]
        : [];

    const variants = offerList.map((o, idx) => {
      const priceVal = o.price ?? o.lowPrice ?? '';
      const avail = String(o.availability || '');
      const available = avail ? !/OutOfStock|Discontinued|SoldOut/i.test(avail) : true;
      return {
        id: String(o.sku || `${key}-${idx}`),
        title: String(o.name || title),
        price: priceVal !== '' ? String(priceVal) : undefined,
        available,
      };
    });

    const rawUrl = String(n.url || '');
    const handle = rawUrl
      ? rawUrl.replace(baseOrigin, '').replace(/^\/(?:products\/)?/, '').replace(/^\/+/, '') || key.replace(/[^a-z0-9]+/g, '-')
      : key.replace(/[^a-z0-9]+/g, '-');

    out.push({
      id: String(n.sku || n.productID || handle),
      title,
      handle,
      body_html: String(n.description || ''),
      variants: variants.length ? variants : [{ id: handle, title, available: true }],
    });
  }
  return out;
}

function deriveBrandNameFromHost(domain: string, siteName: string, htmlTitle: string): string {
  const candidate = (siteName || htmlTitle || '').split(/[|–—·:]/)[0].trim();
  if (candidate && candidate.length >= 2 && candidate.length <= 60 && !/just a moment|cloudflare|403|404/i.test(candidate)) {
    return candidate;
  }
  const stem = domain.split('.')[0] || domain;
  return stem.charAt(0).toUpperCase() + stem.slice(1);
}

/** Fetch public low-star reviews from detected Shopify review widgets (Judge.me, Okendo, Yotpo, Stamped). */
export async function fetchStorefrontWidgetReviews(
  domain: string,
  meta: HtmlMetadata,
  fallbackUrl: string,
): Promise<ReviewItem[]> {
  const reviews: ReviewItem[] = [];
  const cfg = meta.reviewWidgetConfig || {};

  // 1. Judge.me public storefront reviews widget endpoint
  if (meta.reviewPlatform === 'JUDGEME' && cfg.judgemeShopDomain) {
    try {
      const url = `https://judge.me/api/v1/widgets/all_reviews_page?shop_domain=${encodeURIComponent(cfg.judgemeShopDomain)}&per_page=30&rating=1`;
      const res = await safePublicFetch(url, { timeoutMs: 6500, accept: 'application/json,text/html' });
      if (res.status === 200) {
        const htmlBody = res.body.trim().startsWith('{')
          ? String((JSON.parse(res.body) as { widget?: string; html?: string }).widget || (JSON.parse(res.body) as { html?: string }).html || '')
          : res.body;
        const revBlocks = htmlBody.split(/jdgm-rev(?:\s|")/i).slice(1);
        for (const block of revBlocks) {
          const scoreMatch = block.match(/data-score=["']?([1-5])["']?/i);
          const rating = scoreMatch ? Number(scoreMatch[1]) : 2;
          const bodyMatch = block.match(/jdgm-rev__body[^>]*>([\s\S]*?)<\/div>/i);
          if (!bodyMatch) continue;
          const text = htmlToText(bodyMatch[1]).trim();
          if (text.length > 12) reviews.push({ rating, text, url: fallbackUrl });
        }
      }
    } catch {
      // optional widget endpoint
    }
  }

  // 2. Okendo public store reviews API
  if (reviews.length < 5 && meta.reviewPlatform === 'OKENDO' && cfg.okendoSubscriberId) {
    try {
      const url = `https://api.okendo.io/v1/stores/${encodeURIComponent(cfg.okendoSubscriberId)}/reviews?limit=35&orderBy=rating%20asc`;
      const res = await safePublicFetch(url, { timeoutMs: 6500, accept: 'application/json' });
      if (res.status === 200 && res.body.trim().startsWith('{')) {
        const data = JSON.parse(res.body) as {
          reviews?: Array<{ rating?: number; title?: string; body?: string; dateCreated?: string }>;
        };
        for (const r of data.reviews || []) {
          const rating = Number(r.rating ?? 5);
          const text = `${r.title || ''} ${r.body || ''}`.trim();
          if (text.length > 10) reviews.push({ rating, text, url: fallbackUrl, date: r.dateCreated });
        }
      }
    } catch {
      // optional Okendo endpoint
    }
  }

  // 3. Yotpo public CDN widget reviews API
  if (reviews.length < 5 && meta.reviewPlatform === 'YOTPO' && cfg.yotpoAppKey) {
    try {
      const url = `https://api-cdn.yotpo.com/v1/widget/${encodeURIComponent(cfg.yotpoAppKey)}/products/yotpo_site_reviews/reviews.json?per_page=35&sort=rating&direction=asc`;
      const res = await safePublicFetch(url, { timeoutMs: 6500, accept: 'application/json' });
      if (res.status === 200 && res.body.trim().startsWith('{')) {
        const data = JSON.parse(res.body) as {
          response?: { reviews?: Array<{ score?: number; title?: string; content?: string; created_at?: string }> };
        };
        for (const r of data.response?.reviews || []) {
          const rating = Number(r.score ?? 5);
          const text = `${r.title || ''} ${r.content || ''}`.trim();
          if (text.length > 10) reviews.push({ rating, text, url: fallbackUrl, date: r.created_at });
        }
      }
    } catch {
      // optional Yotpo endpoint
    }
  }

  // 4. Stamped.io public widget reviews API
  if (reviews.length < 5 && meta.reviewPlatform === 'STAMPED') {
    try {
      const hashParam = cfg.stampedStoreHash ? `&sId=${encodeURIComponent(cfg.stampedStoreHash)}` : '';
      const url = `https://stamped.io/api/widget/reviews?storeUrl=${encodeURIComponent(domain)}${hashParam}&minRating=1&maxRating=3&take=30`;
      const res = await safePublicFetch(url, { timeoutMs: 6500, accept: 'application/json' });
      if (res.status === 200 && res.body.trim().startsWith('{')) {
        const data = JSON.parse(res.body) as {
          data?: Array<{ reviewRating?: number; reviewTitle?: string; reviewMessage?: string; reviewDate?: string }>;
        };
        for (const r of data.data || []) {
          const rating = Number(r.reviewRating ?? 2);
          const text = `${r.reviewTitle || ''} ${r.reviewMessage || ''}`.trim();
          if (text.length > 10) reviews.push({ rating, text, url: fallbackUrl, date: r.reviewDate });
        }
      }
    } catch {
      // optional Stamped endpoint
    }
  }

  return reviews;
}

/**
 * Exclude seasonal promo bundles, free gifts, travel minis, samplers, and starter kits from triggering
 * core-product `STOCKOUT_DELAY` signals (prevents false-positive stockout inflation).
 */
export function isPromoOrNonCoreSkuTitle(title: string): boolean {
  const t = String(title || '').trim();
  if (!t) return true;
  return /\b(free\s*gifts?|gift\s*card|gift\s*set|bundle|kit\b|sampler|sample\s*(?:pack|sachet|size|kit)?|travel\s*size|discovery|mystery|buy\s*\d+\s*get|back\s*to\s*school|starter\s*(?:pack|kit|set)|trial\s*(?:pack|size|kit)|mini\b|accessory|accessories|dispenser|tin\s*only|pouch\s*only|replacement\s*(?:lid|cap|pump)|e-?gift|membership|subscription\s*box)\b/i.test(
    t,
  );
}

/** Zero-cost Reddit / Trustpilot public complaint radar for brands lacking paid Amazon review pulls. */
export async function enrichBrandPublicReviewPain(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  brandName: string,
): Promise<number> {
  const existingDefects = Number(
    (
      await pool.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM commercial_signals
         WHERE workspace_id = $1 AND brand_id = $2
           AND signal_type IN ('DISSOLUTION_FAILURE','LEAKAGE','CLUMPING','PACKAGING_DAMAGE','PERFORMANCE_ODOR')`,
        [workspaceId, brandId],
      )
    ).rows[0]?.n || 0,
  );
  if (existingDefects > 0) return 0;

  const clean = brandName.replace(/"/g, '').trim();
  if (clean.length < 3) return 0;

  try {
    const hits = await searchSearxng(
      `(site:reddit.com/r/laundry OR site:reddit.com/r/CleaningTips OR site:reddit.com/r/ZeroWaste OR site:trustpilot.com) "${clean}" ("dissolve" OR "residue" OR "leak" OR "burst" OR "clump" OR "stuck together" OR "zipper")`,
      8,
    );
    const cleanLower = clean.toLowerCase();
    const sigTokens = cleanLower
      .split(/\s+/)
      .filter((t) => t.length >= 3 && !/^(the|and|for|clean|earth|home|eco|pure|true|new|natural|fresh|care|wash|laundry|soap|co|inc|llc)$/i.test(t));
    const reviews: ReviewItem[] = [];
    for (const h of hits) {
      const txt = `${h.title} ${h.content}`.trim();
      const txtLower = txt.toLowerCase();
      const brandMatched =
        txtLower.includes(cleanLower) ||
        (sigTokens.length > 0 && sigTokens.every((t) => new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(txt)));
      if (!brandMatched) continue;
      if (
        /(didn'?t\s*dissolve|did\s*not\s*dissolve|not\s*dissolv|doesn'?t\s*dissolve|won'?t\s*dissolve|undissolved|residue|gunk|slimy|burst|leak|popped|clump|stuck\s+together|zipper|child\s+lock|no\s+scent|smells?\s+bad)/i.test(
          txt,
        )
      ) {
        reviews.push({ rating: 2, text: txt, url: h.url });
      }
    }
    const clusters = clusterReviewDefects(reviews);
    let created = 0;
    for (const cluster of clusters) {
      const isSingle = cluster.count <= 1;
      await upsertSignal(pool, workspaceId, brandId, {
        signalType: cluster.signalType,
        trustTier: isSingle ? 'INFERRED_HYPOTHESIS' : 'AGGREGATED_SIGNAL',
        severityScore: isSingle ? 10 : Math.max(15, cluster.severityScore - 2),
        sampleSize: cluster.sampleSize,
        headline: `社区/评价公开痛点：${cluster.headline}`,
        summary: cluster.quotes[0]?.quote || cluster.headline,
        verbatimQuotes: cluster.quotes,
        sourceConnectorType: 'SHOPIFY_STOREFRONT_PROBE',
        sourceUrl: cluster.quotes[0]?.url || '',
        dedupKey: `public-pain:${cluster.signalType}`,
      });
      created++;
    }
    return created;
  } catch {
    return 0;
  }
}

const NON_TARGET_SKU_FORM_FACTOR_RE =
  /\b(scent\s*oil|essential\s*oil|fragrance\s*oil|glass\s*dropper|dropper|wool\s*dryer\s*ball|dryer\s*balls?|liquid\s*(?:laundry\s*)?detergent|bio\s*laundry\s*detergent|hand\s*wash|delicate\s*wash|dish\s*soap|laundry\s*powder|enzyme\s*booster\s*powder|spray|mist|candle|diffuser|beaker|scoop|towel|brush|accessories?|accessory)\b/i;

const HARDWARE_CONTAINER_SKU_RE =
  /\b(storage\s*(?:container|bin|box|jar|tin|caddy)|holder|organizer|dispenser|canister|acrylic\s*box|glass\s*jar|tin\s*only|empty\s*(?:jar|tin|container|bottle)|lid\s*only|scoop\s*only)\b/i;

/**
 * Strictly classify a storefront SKU by its title & product_type first,
 * only consulting body_html when the title does NOT explicitly declare a non-target form factor
 * (e.g. "Signature Scent Oil + Glass Dropper" mentioning "scent booster" in body copy).
 */
export function classifyStorefrontSkuCategories(
  title: string,
  productType = '',
  bodyHtml = '',
): ProductCategory[] {
  const headerText = `${title || ''} ${productType || ''}`.trim();
  if (HARDWARE_CONTAINER_SKU_RE.test(headerText)) {
    return [];
  }
  const headerCats = detectCategoriesFromText(headerText);
  if (headerCats.length > 0) return headerCats;

  if (NON_TARGET_SKU_FORM_FACTOR_RE.test(headerText)) {
    return [];
  }

  const bodySnippet = htmlToText(bodyHtml || '').slice(0, 500);
  return detectCategoriesFromText(`${headerText} ${bodySnippet}`);
}

/**
 * Extract the merchant's true native base currency from storefront HTML.
 * Shopify Markets auto-geolocates visitor IP currency into `Shopify.currency.active` with `rate != 1.0`
 * (e.g. a US/AU/SE store viewed from a JP proxy shows `{"active":"JPY","rate":"161.5"}`).
 * Reject FX-converted visitor currencies and fall back to schema.org `priceCurrency` when available.
 */
export function extractNativeStoreCurrency(html: string): { currency: string; isFxConverted: boolean } {
  const shopifyBlock = html.match(/Shopify\.currency\s*=\s*(\{[^}]+\})/i)?.[1] || '';
  const activeCur = shopifyBlock.match(/"active"\s*:\s*"([A-Z]{3})"/i)?.[1]?.toUpperCase() || '';
  const rateRaw = shopifyBlock.match(/"rate"\s*:\s*"?([0-9.]+)"?/i)?.[1];
  const rateNum = rateRaw ? Number(rateRaw) : NaN;
  const isFxConverted = Boolean(activeCur && Number.isFinite(rateNum) && Math.abs(rateNum - 1) > 0.001);

  const jsonLdPriceCur = html.match(/"priceCurrency"\s*:\s*"([A-Z]{3})"/i)?.[1]?.toUpperCase() || '';
  const ogPriceCur = html.match(/property=["']og:price:currency["'][^>]+content=["']([A-Z]{3})["']/i)?.[1]?.toUpperCase() || '';

  if (activeCur && !isFxConverted) {
    return { currency: activeCur, isFxConverted: false };
  }
  if (isFxConverted) {
    if (jsonLdPriceCur && jsonLdPriceCur !== activeCur) {
      return { currency: jsonLdPriceCur, isFxConverted: false };
    }
    if (ogPriceCur && ogPriceCur !== activeCur) {
      return { currency: ogPriceCur, isFxConverted: false };
    }
    return { currency: '', isFxConverted: true };
  }
  if (ogPriceCur) return { currency: ogPriceCur, isFxConverted: false };
  if (jsonLdPriceCur) return { currency: jsonLdPriceCur, isFxConverted: false };
  return { currency: '', isFxConverted: false };
}

export async function probeStorefrontDomain(
  pool: pg.Pool,
  workspaceId: string,
  rawUrlOrDomain: string,
  options: { discoverySource?: string; hintBrandName?: string; icpSegmentHint?: 'A1_NATIVE' | 'A2_ADJACENT' | 'B_DISTRIBUTOR'; countryHint?: string } = {},
): Promise<ProbeStorefrontOutcome | null> {
  const domain = normalizeDomain(rawUrlOrDomain);
  if (!domain || isNonBrandDirectoryHost(domain)) return null;

  // A second source can add evidence to a verified storefront without probing its catalogue again.
  if (options.discoverySource && options.discoverySource !== 'INSTANT_DEEP_DIVE') {
    const { rows: [known] } = await pool.query<{
      id: string; canonical_name: string; aliases: string[]; icp_segment: string; excluded: boolean; audited: string;
    }>(
      `SELECT b.id, b.canonical_name, b.aliases, b.icp_segment,
              b.icp_segment IN ('REJECTED','SELF_MANUFACTURER','EXCLUDED_GIANT') OR o.status = 'DISQUALIFIED' AS excluded,
              CASE WHEN b.metadata->>'website_verified' = 'true' AND b.metadata ? 'total_storefront_skus'
                   THEN b.metadata->>'factory_audited_at' END AS audited
       FROM brands b LEFT JOIN opportunities o ON o.brand_id = b.id AND o.workspace_id = b.workspace_id
       WHERE b.workspace_id = $1 AND b.normalized_domain = $2`, [workspaceId, domain],
    );
    if (known) {
      const hint = normalizeCompanyName(options.hintBrandName);
      if (hint && ![known.canonical_name, ...known.aliases].some(n => normalizeCompanyName(n) === hint)) {
        throw new BrandIdentityConflict(`官网 ${domain} 已归属其他品牌，暂不绑定`);
      }
      if (known.excluded || Date.now() - Date.parse(known.audited) < 7 * 86_400_000) {
        if (!known.excluded) await pool.query(
          `UPDATE brands SET discovery_sources = array_append(discovery_sources, $2)
           WHERE id = $1 AND NOT ($2 = ANY(discovery_sources))`, [known.id, options.discoverySource],
        );
        return {
          brandId: known.id, created: false, domain, brandName: known.canonical_name, icpSegment: known.icp_segment,
          excludedGiant: Boolean(known.excluded), skusUpserted: 0, signalsUpserted: 0, contactsFound: 0,
        };
      }
    }
  }

  const baseOrigin = `https://${domain}`;
  let platform: 'SHOPIFY' | 'WOOCOMMERCE' | 'CUSTOM' = 'CUSTOM';
  let products: ShopifyProduct[] = [];
  let htmlMeta: HtmlMetadata = {
    title: '',
    siteName: '',
    description: '',
    emails: [],
    myshopifyDomain: '',
    jsonLdObjects: [],
    reviewPlatform: '',
    reviewWidgetConfig: {},
    discoveredSubpaths: { contactPaths: [], aboutPaths: [] },
    linkedinCompanyUrls: [],
    linkedinPersonUrls: [],
  };
  let homepageUrl = '';
  let homepageText = '';
  let storeCurrency = '';
  let storeCurrencyFxConverted = false;
  let homeStatus = 0;
  let homeBody = '';
  let usedBrowserFallback = false;

  // 1. Fetch Homepage HTML cleanly (L1 HTTP)
  try {
    const home = await safePublicFetch(baseOrigin, { timeoutMs: 8000 });
    homeStatus = home.status;
    homeBody = home.body;
    if (home.status >= 200 && home.status < 400) {
      htmlMeta = extractHtmlMetadata(home.body);
      homepageUrl = home.finalUrl;
      homepageText = htmlToText(home.body).slice(0, 6000);
      if (htmlMeta.myshopifyDomain || /cdn\.shopify\.com/i.test(home.body)) platform = 'SHOPIFY';
      else if (/woocommerce|wp-content/i.test(home.body)) platform = 'WOOCOMMERCE';
      const curInfo = extractNativeStoreCurrency(home.body);
      storeCurrency = curInfo.currency;
      storeCurrencyFxConverted = curInfo.isFxConverted;
    }
  } catch {
    // Homepage may reject or rate-limit, still attempt structured JSON endpoints & L2 browser fallback
  }

  // 2. Try Shopify /products.json (structured product & stockout truth)
  for (const endpoint of [`${baseOrigin}/products.json?limit=250`, `${baseOrigin}/collections/all/products.json?limit=150`]) {
    if (products.length) break;
    try {
      const res = await safePublicFetch(endpoint, { timeoutMs: 8000, accept: 'application/json' });
      if (res.status === 200 && res.body.trim().startsWith('{')) {
        const parsed = JSON.parse(res.body) as { products?: ShopifyProduct[] };
        if (Array.isArray(parsed.products) && parsed.products.length > 0) {
          products = parsed.products;
          platform = 'SHOPIFY';
        }
      }
    } catch {
      // ignore non-shopify
    }
  }

  // 3. Fallback to WooCommerce Store API if Shopify didn't return items
  if (!products.length) {
    try {
      const wcRes = await safePublicFetch(`${baseOrigin}/wp-json/wc/store/v1/products?per_page=50`, {
        timeoutMs: 8000,
        accept: 'application/json',
      });
      if (wcRes.status === 200 && wcRes.body.trim().startsWith('[')) {
        const wcItems = JSON.parse(wcRes.body) as Array<{
          id: number;
          name: string;
          slug: string;
          description?: string;
          short_description?: string;
          is_in_stock?: boolean;
          prices?: { price?: string; currency_minor_unit?: number };
          permalink?: string;
        }>;
        if (Array.isArray(wcItems) && wcItems.length > 0) {
          platform = 'WOOCOMMERCE';
          products = wcItems.map((item) => {
            const minor = Number(item.prices?.currency_minor_unit ?? 2);
            const rawPrice = Number(item.prices?.price ?? 0);
            const priceStr = rawPrice > 0 ? (rawPrice / Math.pow(10, minor)).toFixed(2) : '';
            return {
              id: item.id,
              title: item.name,
              handle: item.slug,
              body_html: `${item.short_description || ''} ${item.description || ''}`,
              variants: [{ id: item.id, title: item.name, price: priceStr, available: item.is_in_stock !== false }],
            };
          });
        }
      }
    } catch {
      // ignore non-woocommerce
    }
  }

  // 3.5. L2 Stealth Browser Fallback when L1 homepage hit Cloudflare/403/WAF or empty SPA shell with no API products
  const l1Check = detectBlockedOrThinHtml(homeStatus, homeBody);
  const needsBrowserFallback =
    isBrowserFetchEnabled() &&
    (l1Check.reason === 'HTTP_BLOCKED' ||
      l1Check.reason === 'WAF_CHALLENGE' ||
      (l1Check.reason === 'THIN_SPA_SHELL' && products.length === 0));

  if (needsBrowserFallback) {
    const rendered = await safeBrowserRender(baseOrigin, {
      waitUntil: 'domcontentloaded',
      settleMs: 1200,
      scrollSteps: 1,
    });
    if (rendered && rendered.html) {
      const renderedCheck = detectBlockedOrThinHtml(rendered.status, rendered.html);
      if (!renderedCheck.shouldFallback || rendered.text.length > homepageText.length + 120) {
        usedBrowserFallback = true;
        const renderedMeta = extractHtmlMetadata(rendered.html);
        htmlMeta = {
          ...renderedMeta,
          title: renderedMeta.title || rendered.title || htmlMeta.title,
          emails: [...new Set([...htmlMeta.emails, ...renderedMeta.emails])],
          linkedinCompanyUrls: [...new Set([...htmlMeta.linkedinCompanyUrls, ...renderedMeta.linkedinCompanyUrls])],
          linkedinPersonUrls: [...new Set([...htmlMeta.linkedinPersonUrls, ...renderedMeta.linkedinPersonUrls])],
        };
        homepageUrl = rendered.finalUrl;
        homepageText = (rendered.text || htmlToText(rendered.html)).slice(0, 8000);
        if (htmlMeta.myshopifyDomain || /cdn\.shopify\.com/i.test(rendered.html)) platform = 'SHOPIFY';
        else if (/woocommerce|wp-content/i.test(rendered.html)) platform = 'WOOCOMMERCE';
        const curInfo = extractNativeStoreCurrency(rendered.html);
        if (curInfo.currency) {
          storeCurrency = curInfo.currency;
          storeCurrencyFxConverted = curInfo.isFxConverted;
        }
      }
    }
  }

  // Hydrate SKU list from Schema.org JSON-LD Product markup when /products.json & WooCommerce API are unavailable
  if (!products.length && htmlMeta.jsonLdObjects.length > 0) {
    products = extractJsonLdProducts(htmlMeta.jsonLdObjects, baseOrigin);
  }

  // Early Giant & Homepage Self-Manufacturer gate BEFORE fetching 10 subpages
  const prelimBrandName = options.hintBrandName || deriveBrandNameFromHost(domain, htmlMeta.siteName, htmlMeta.title);
  const prelimCcTld = inferCountryFromCcTld(domain);
  const prelimCountry =
    prelimCcTld ||
    (options.countryHint ? options.countryHint.toUpperCase() : '') ||
    inferMarketCountry(domain, storeCurrency || null);
  const prelimGiant = detectGiantParent(prelimBrandName, domain);
  const prelimSelfMfg = detectSelfManufacturer(prelimBrandName, domain, homepageText);
  if (prelimGiant.isGiant || prelimSelfMfg.isSelfMfg) {
    const blocked = await upsertBrandEntity(pool, workspaceId, {
      canonicalName: prelimBrandName,
      domain,
      website: baseOrigin,
      hqCountry: prelimCountry,
      icpSegment: prelimGiant.isGiant ? 'EXCLUDED_GIANT' : 'SELF_MANUFACTURER',
      parentCompany: prelimGiant.parent,
      storefrontPlatform: platform,
      discoverySource: options.discoverySource || 'SHOPIFY_STOREFRONT_PROBE',
      metadata: prelimSelfMfg.isSelfMfg
        ? { exclusion_reason: prelimSelfMfg.reason, factory_audit_status: 'SELF_MANUFACTURER_CONFIRMED', factory_audited_at: new Date().toISOString() }
        : {},
    });
    return {
      brandId: blocked.id,
      created: blocked.created,
      domain,
      brandName: blocked.canonicalName,
      icpSegment: blocked.icpSegment,
      skusUpserted: 0,
      signalsUpserted: 0,
      contactsFound: 0,
      excludedGiant: true,
    };
  }

  // 4. Smart Concurrent Subpage Probing (prioritize real links discovered on homepage, bounded to 4 parallel requests)
  const contactCandidates = [
    ...new Set([
      ...(htmlMeta.discoveredSubpaths?.contactPaths || []),
      '/pages/wholesale',
      '/pages/contact',
      '/contact',
    ]),
  ].slice(0, 4);

  const aboutCandidates = [
    ...new Set([
      ...(htmlMeta.discoveredSubpaths?.aboutPaths || []),
      '/about',
      '/pages/about',
      '/pages/our-story',
      '/pages/faq',
      '/pages/sustainability',
    ]),
  ].slice(0, 6);

  const subpagePool = [...new Set([...contactCandidates, ...aboutCandidates])];
  let aboutAndSustainabilityText = homepageText;
  let sourcingRequest = extractSourcingRequest(homepageText, homepageUrl, domain);

  // Fetch in parallel batches of 4 so domain probe completes in ~3-5s instead of 45s serial wait
  for (let i = 0; i < subpagePool.length; i += 4) {
    const batch = subpagePool.slice(i, i + 4);
    const results = await Promise.allSettled(
      batch.map((subPath) => safePublicFetch(`${baseOrigin}${subPath}`, { timeoutMs: 4200 })),
    );
    for (const r of results) {
      if (r.status !== 'fulfilled' || r.value.status !== 200) continue;
      const subMeta = extractHtmlMetadata(r.value.body);
      htmlMeta.emails = [...new Set([...htmlMeta.emails, ...subMeta.emails])];
      htmlMeta.linkedinCompanyUrls = [...new Set([...htmlMeta.linkedinCompanyUrls, ...subMeta.linkedinCompanyUrls])];
      htmlMeta.linkedinPersonUrls = [...new Set([...htmlMeta.linkedinPersonUrls, ...subMeta.linkedinPersonUrls])];
      if (!htmlMeta.reviewPlatform && subMeta.reviewPlatform) {
        htmlMeta.reviewPlatform = subMeta.reviewPlatform;
        htmlMeta.reviewWidgetConfig = { ...htmlMeta.reviewWidgetConfig, ...subMeta.reviewWidgetConfig };
      }
      const text = htmlToText(r.value.body).slice(0, 40_000);
      sourcingRequest ??= extractSourcingRequest(text, r.value.finalUrl, domain);
      aboutAndSustainabilityText += ' ' + text;
    }
    if (detectSelfManufacturer('', domain, aboutAndSustainabilityText).isSelfMfg) break;
  }

  const brandName = options.hintBrandName || deriveBrandNameFromHost(domain, htmlMeta.siteName, htmlMeta.title);
  const ccTldCountry = inferCountryFromCcTld(domain);
  const marketCountry =
    ccTldCountry ||
    (options.countryHint ? options.countryHint.toUpperCase() : '') ||
    inferMarketCountry(domain, storeCurrency || null);
  const giant = detectGiantParent(brandName, domain);
  const selfMfg = detectSelfManufacturer(brandName, domain, aboutAndSustainabilityText);
  if (giant.isGiant || selfMfg.isSelfMfg) {
    const blocked = await upsertBrandEntity(pool, workspaceId, {
      canonicalName: brandName,
      domain,
      website: baseOrigin,
      hqCountry: marketCountry,
      icpSegment: giant.isGiant ? 'EXCLUDED_GIANT' : 'SELF_MANUFACTURER',
      parentCompany: giant.parent,
      storefrontPlatform: platform,
      discoverySource: options.discoverySource || 'SHOPIFY_STOREFRONT_PROBE',
      metadata: selfMfg.isSelfMfg ? { exclusion_reason: selfMfg.reason } : {},
    });
    return {
      brandId: blocked.id,
      created: blocked.created,
      domain,
      brandName: blocked.canonicalName,
      icpSegment: blocked.icpSegment,
      skusUpserted: 0,
      signalsUpserted: 0,
      contactsFound: 0,
      excludedGiant: true,
    };
  }

  // Filter out third-party marketplace vendors if storefront sells multiple external brands
  const brandNormStem = brandName.toLowerCase().replace(/[^a-z0-9]/g, '');
  const domNormStem = domain.split('.')[0].replace(/[^a-z0-9]/g, '');
  const distinctVendors = new Set(products.map((p) => (p.vendor || '').trim().toLowerCase()).filter(Boolean));
  const isMultiBrandRetailer = distinctVendors.size >= 4;
  const ownProducts = isMultiBrandRetailer
    ? products.filter((p) => {
        const v = (p.vendor || '').toLowerCase().replace(/[^a-z0-9]/g, '');
        if (!v) return false;
        const bKey = brandNormStem.slice(0, Math.min(6, brandNormStem.length));
        const dKey = domNormStem.slice(0, Math.min(6, domNormStem.length));
        return (bKey.length >= 3 && (v.includes(bKey) || brandNormStem.includes(v.slice(0, 5)))) || (dKey.length >= 3 && v.includes(dKey));
      })
    : products;
  // Never claim 3rd-party brands' SKUs as own-brand when a multi-brand store has zero own-label products
  const scopedProducts = isMultiBrandRetailer ? ownProducts : products;

  // Classify products & detect A1 vs A2 Adjacent
  const detectedCats = new Set<ProductCategory>();
  const targetSkus: Array<{
    externalSkuId: string;
    category: ProductCategory;
    title: string;
    packCount: number | null;
    priceUsd: number | null;
    pricePerUnit: number | null;
    inStock: boolean;
    productUrl: string;
    raw: Record<string, unknown>;
  }> = [];
  const allPrices: number[] = [];
  const combinedCatalogText = [
    htmlMeta.title,
    htmlMeta.description,
    homepageText.slice(0, 2000),
    ...scopedProducts.slice(0, 40).map((p) => `${p.title} ${p.product_type || ''} ${Array.isArray(p.tags) ? p.tags.join(' ') : p.tags || ''}`),
  ].join(' ');

  for (const prod of scopedProducts) {
    const cats = classifyStorefrontSkuCategories(prod.title, prod.product_type || '', prod.body_html || '');
    const variants = Array.isArray(prod.variants) ? prod.variants : [];
    const rawPrices = variants.map((v) => Number(v.price)).filter((n) => Number.isFinite(n) && n > 0);
    const rawMinPrice = rawPrices.length ? Math.min(...rawPrices) : null;
    // Never treat FX-converted or non-USD/CAD currencies (e.g. JPY/KRW/EUR) as USD
    const minPrice =
      rawMinPrice === null || storeCurrencyFxConverted
        ? null
        : storeCurrency === 'USD'
          ? rawMinPrice
          : storeCurrency === 'CAD'
            ? Number((rawMinPrice * 0.73).toFixed(2))
            : !storeCurrency && marketCountry === 'US'
              ? rawMinPrice
              : null;
    if (minPrice) allPrices.push(minPrice);

    const inStock = variants.length ? variants.some((v) => v.available !== false) : true;
    const primaryVariantTitle = variants[0]?.title && variants[0].title !== 'Default Title' ? `${prod.title} (${variants[0].title})` : prod.title;
    const { packCount, pricePerUnit } = parsePackCountAndUnitPrice(primaryVariantTitle, minPrice);

    if (cats.length > 0) {
      for (const c of cats) detectedCats.add(c);
      targetSkus.push({
        externalSkuId: String(prod.id || prod.handle),
        category: cats[0],
        title: prod.title,
        packCount,
        priceUsd: minPrice,
        pricePerUnit,
        inStock,
        productUrl: `${baseOrigin}/products/${prod.handle}`,
        raw: { product_type: prod.product_type, currency: storeCurrency, raw_min_price: rawMinPrice, variants: variants.slice(0, 5), platform },
      });
    }
  }

  if (!products.length && !homepageText && options.discoverySource === 'SHOPIFY_STOREFRONT_PROBE') {
    throw new Error(`官网或商品目录不可用 (HTTP ${homeStatus})`);
  }

  // Fallback check on homepage/ld+json only if `/products.json` & WooCommerce returned no structured catalog
  if (targetSkus.length === 0 && scopedProducts.length === 0) {
    const pageCats = detectCategoriesFromText(combinedCatalogText);
    for (const c of pageCats) detectedCats.add(c);
  }

  const avgPriceUsd = allPrices.length ? allPrices.reduce((a, b) => a + b, 0) / allPrices.length : null;
  const adjacent = detectAdjacentHomeScentSignal(combinedCatalogText, avgPriceUsd);

  let icpSegment: 'A1_NATIVE' | 'A2_ADJACENT' | 'B_DISTRIBUTOR' | 'BELOW_MOQ' =
    options.icpSegmentHint === 'B_DISTRIBUTOR' ? 'B_DISTRIBUTOR' : 'A1_NATIVE';
  if (icpSegment !== 'B_DISTRIBUTOR') {
    if (detectedCats.size === 0 && adjacent.matched) {
      icpSegment = 'A2_ADJACENT';
    } else if (detectedCats.size === 0 && products.length === 0 && !htmlMeta.title) {
      return null;
    } else if (detectedCats.size === 0 && !adjacent.matched) {
      return null;
    }
  } else if (detectedCats.size === 0 && !htmlMeta.title && products.length === 0) {
    return null;
  }

  // Extract embedded JSON-LD reviews + live Shopify widget reviews (Judge.me / Okendo / Yotpo / Stamped)
  const collectedReviews: ReviewItem[] = [];
  for (const obj of htmlMeta.jsonLdObjects) {
    if (Array.isArray(obj.review)) {
      for (const r of obj.review as Array<Record<string, unknown>>) {
        const ratingObj = r.reviewRating as Record<string, unknown> | undefined;
        const ratingVal = Number(ratingObj?.ratingValue ?? 5);
        const body = String(r.reviewBody || r.description || '').trim();
        if (body) collectedReviews.push({ rating: ratingVal, text: body, url: baseOrigin });
      }
    }
  }

  if (htmlMeta.reviewPlatform) {
    const widgetReviews = await fetchStorefrontWidgetReviews(
      domain,
      htmlMeta,
      targetSkus[0]?.productUrl || baseOrigin,
    ).catch(() => []);
    collectedReviews.push(...widgetReviews);
  }

  const verifiedStorefrontLinkedin =
    htmlMeta.linkedinCompanyUrls.find((url) => {
      const check = auditStoredCompanyLinkedinUrl({ brandName, domain, linkedinUrl: url });
      return check.valid || check.reason.startsWith('AMBIGUOUS_SINGLE_WORD');
    }) || '';

  const brand = await upsertBrandEntity(pool, workspaceId, {
    canonicalName: brandName,
    domain,
    website: baseOrigin,
    hqCountry: marketCountry,
    linkedinUrl: verifiedStorefrontLinkedin,
    icpSegment,
    storefrontPlatform: platform,
    categories: [...detectedCats],
    discoverySource: options.discoverySource || 'SHOPIFY_STOREFRONT_PROBE',
    metadata: {
      total_storefront_skus: scopedProducts.length,
      avg_sku_price_usd: avgPriceUsd ? Number(avgPriceUsd.toFixed(2)) : null,
      store_currency: storeCurrency || undefined,
      store_currency_fx_converted: storeCurrencyFxConverted || undefined,
      review_platform: htmlMeta.reviewPlatform || undefined,
      myshopify_domain: htmlMeta.myshopifyDomain || undefined,
      website_verified: true,
      sourcing_request_url: sourcingRequest?.sourceUrl ?? null,
      factory_audit_status: 'UNKNOWN',
      factory_audit_evidence: '未发现明确自产声明，是否外包仍需核实',
      factory_audit_method: 'WEBSITE_SUBPAGES',
      factory_audited_at: new Date().toISOString(),
      ...(usedBrowserFallback ? { browser_rendered: true } : {}),
    },
  });

  let skusUpserted = 0;
  let signalsUpserted = 0;
  if (sourcingRequest && brand.normalizedDomain === domain) {
    await upsertSignal(pool, workspaceId, brand.id, sourcingRequest);
    signalsUpserted++;
  }

  for (const sku of targetSkus.slice(0, 15)) {
    const skuId = await upsertSku(pool, workspaceId, brand.id, {
      channel: platform === 'WOOCOMMERCE' ? 'WOOCOMMERCE' : 'SHOPIFY',
      externalSkuId: sku.externalSkuId,
      category: sku.category,
      title: sku.title,
      packCount: sku.packCount,
      priceUsd: sku.priceUsd,
      pricePerUnit: sku.pricePerUnit,
      inStock: sku.inStock,
      productUrl: sku.productUrl,
      rawAttributes: sku.raw,
    });
    skusUpserted++;

    if (!sku.inStock && !isPromoOrNonCoreSkuTitle(sku.title)) {
      await upsertSignal(pool, workspaceId, brand.id, {
        skuId,
        signalType: 'STOCKOUT_DELAY',
        trustTier: 'STRUCTURED_FACT',
        severityScore: 21,
        sampleSize: 1,
        headline: `独立站主力单品「${sku.title}」当前全部变体处于缺货状态 (Out of Stock)`,
        summary: `直接抓取 ${sku.productUrl} 结构化商品接口，全部变体均返回 available: false。`,
        verbatimQuotes: [
          {
            quote: `SKU: "${sku.title}" | Price: ${sku.priceUsd ? `$${sku.priceUsd.toFixed(2)} ${storeCurrency}` : storeCurrency} | Variants available: false`,
            url: sku.productUrl,
          },
        ],
        sourceConnectorType: options.discoverySource || 'SHOPIFY_STOREFRONT_PROBE',
        sourceUrl: sku.productUrl,
        dedupKey: `stockout:${sku.externalSkuId}`,
      });
      signalsUpserted++;
    }
  }

  // Emit structured storefront shelf signal or A2 adjacent expansion signal
  if (targetSkus.length > 0) {
    const nonBundle = targetSkus.filter((s) => !/\b(bundle|kit|sampler|case|pack of \d)\b/i.test(s.title));
    const poolSkus = nonBundle.length ? nonBundle : targetSkus;
    const priced = poolSkus.find((s) => s.pricePerUnit !== null) || poolSkus[0];
    const productsApiUrl = `${baseOrigin}/products.json?limit=250`;
    await upsertSignal(pool, workspaceId, brand.id, {
      signalType: detectedCats.has('LAUNDRY_SHEETS') && !detectedCats.has('LAUNDRY_PODS')
        ? 'CATEGORY_GAP'
        : 'STOREFRONT_ACTIVE_SKU',
      trustTier: 'STRUCTURED_FACT',
      severityScore: detectedCats.has('LAUNDRY_SHEETS') && !detectedCats.has('LAUNDRY_PODS') ? 18 : 12,
      sampleSize: targetSkus.length,
      headline: detectedCats.has('LAUNDRY_SHEETS') && !detectedCats.has('LAUNDRY_PODS')
        ? `在售洗衣片但尚无凝珠SKU：${priced.title}${priced.priceUsd ? ` ($${priced.priceUsd})` : ''}，具备凝珠扩品空间`
        : `独立站结构化验证在售 ${targetSkus.length} 个目标品类 SKU（代表款 ${priced.title}${priced.pricePerUnit ? `，折合 $${priced.pricePerUnit.toFixed(2)}/粒` : ''}）`,
      summary: `来源 ${productsApiUrl} 结构化商品接口（币种 ${storeCurrency}），共识别 ${scopedProducts.length} 个站内商品，目标品类：${[...detectedCats].join(', ')}。`,
      verbatimQuotes: poolSkus.slice(0, 2).map((s) => ({
        quote: `"${s.title}" | ${s.packCount ? `${s.packCount} ct` : 'pack N/A'} | ${s.priceUsd ? `$${s.priceUsd.toFixed(2)} ${storeCurrency}` : storeCurrency} | in_stock=${s.inStock}`,
        url: s.productUrl,
      })),
      sourceConnectorType: options.discoverySource || 'SHOPIFY_STOREFRONT_PROBE',
      sourceUrl: priced.productUrl,
      dedupKey: `shelf:${domain}`,
    });
    signalsUpserted++;
  } else if (icpSegment === 'A2_ADJACENT') {
    const sampleItems = scopedProducts.slice(0, 3).map((p) => p.title).join('；');
    await upsertSignal(pool, workspaceId, brand.id, {
      signalType: 'ADJACENT_EXPANSION',
      trustTier: 'STRUCTURED_FACT',
      severityScore: 14,
      sampleSize: scopedProducts.length || 1,
      headline: `A2 跨界扩品品牌：${adjacent.detail}`,
      summary: `独立站 ${baseOrigin} 拥有 ${scopedProducts.length || '多个'} 在售香氛/家居洗护单品，暂未上线凝珠或留香珠。`,
      verbatimQuotes: sampleItems
        ? [{ quote: `Storefront (${storeCurrency}) sample SKUs: ${sampleItems}`, url: `${baseOrigin}/products.json` }]
        : [],
      sourceConnectorType: options.discoverySource || 'SHOPIFY_STOREFRONT_PROBE',
      sourceUrl: baseOrigin,
      dedupKey: `adjacent:${domain}`,
    });
    signalsUpserted++;
  }

  // Cluster embedded JSON-LD + live widget reviews
  const defectClusters = clusterReviewDefects(collectedReviews);
  for (const cluster of defectClusters) {
    const isSingle = cluster.count <= 1;
    await upsertSignal(pool, workspaceId, brand.id, {
      signalType: cluster.signalType,
      trustTier: isSingle ? 'INFERRED_HYPOTHESIS' : 'AGGREGATED_SIGNAL',
      severityScore: isSingle ? 10 : cluster.severityScore,
      sampleSize: cluster.sampleSize,
      headline: `${htmlMeta.reviewPlatform ? `[${htmlMeta.reviewPlatform}] ` : ''}${cluster.headline}`,
      summary: cluster.quotes[0]?.quote || cluster.headline,
      verbatimQuotes: cluster.quotes,
      sourceConnectorType: options.discoverySource || 'SHOPIFY_STOREFRONT_PROBE',
      sourceUrl: cluster.quotes[0]?.url || baseOrigin,
      dedupKey: `review:${cluster.signalType}`,
    });
    signalsUpserted++;
  }

  // Save discovered storefront emails strictly validated against brand domain & unified role classification
  let contactsFound = 0;
  for (const email of htmlMeta.emails.slice(0, 8)) {
    const check = classifyEmailAddress(email, domain);
    if (!check.accepted) continue;
    const local = email.split('@')[0] || '';
    const displayName =
      check.role === 'WHOLESALE_CHANNEL'
        ? 'Wholesale & Partnerships'
        : check.role === 'FOUNDER'
          ? 'Founder Inbox'
          : check.role === 'GENERIC_FALLBACK'
            ? 'Storefront Contact'
            : local.includes('.')
              ? local
                  .split('.')
                  .filter((p) => p.length >= 2)
                  .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
                  .join(' ')
              : 'Operations / Sourcing';
    await upsertContact(pool, workspaceId, brand.id, {
      fullName: displayName,
      jobTitle: check.label,
      seniorityRole: check.role,
      email,
      deliverability: check.deliverability,
      sourceProvider: 'STOREFRONT_PAGE',
      sourceUrl: baseOrigin,
    });
    if (!check.blocked) contactsFound++;
  }

  for (const liUrl of htmlMeta.linkedinPersonUrls.slice(0, 4)) {
    const slugMatch = liUrl.match(/linkedin\.com\/in\/([^/?#]+)/i);
    const cleanedSlug = (slugMatch?.[1] || '')
      .replace(/-[0-9a-f]{5,}$/i, '')
      .replace(/-\d{3,}$/, '');
    const words = cleanedSlug
      .split(/[-_]+/)
      .filter((w) => w.length >= 2 && /^[a-z]+$/i.test(w))
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
    if (words.length < 2) continue;
    await upsertContact(pool, workspaceId, brand.id, {
      fullName: words.slice(0, 4).join(' '),
      jobTitle: 'Official Site Profile Link',
      seniorityRole: 'OPS_SUPPLY_CHAIN',
      email: '',
      deliverability: 'LINKEDIN_ONLY',
      linkedinUrl: liUrl,
      sourceProvider: 'STOREFRONT_PAGE',
      sourceUrl: baseOrigin,
    });
    contactsFound++;
  }

  return {
    brandId: brand.id,
    created: brand.created,
    domain,
    brandName: brand.canonicalName,
    icpSegment: brand.icpSegment,
    skusUpserted,
    signalsUpserted,
    contactsFound,
    excludedGiant: false,
    usedBrowserFallback,
  };
}

const INDEPENDENT_D2C_SEEDS = [
  'laundrysauce.com',
  'dirtylabs.com',
  'hotelcollection.com',
  'cutiepods.com',
  'sudssustainablepods.com',
  'lavapodusa.com',
  'ocean-saver.com',
  'mollyssuds.com',
  'grabgreenhome.com',
  'frey.com',
  'branchbasics.com',
  'nelliesclean.com',
  'earthbreeze.com',
  'tru.earth',
  'dedcool.com',
  'snif.co',
];

export async function runShopifyDiscoveryRadar(
  pool: pg.Pool,
  workspaceId: string,
  maxDomains = 14,
) {
  const queryPool = [
    'inurl:/products/ "laundry pods" -site:amazon.com -site:walmart.com -site:target.com',
    'inurl:/products/ ("dishwasher pods" OR "dishwasher tablets") -site:amazon.com -site:walmart.com',
    'inurl:/products/ "laundry detergent sheets" -site:amazon.com -site:walmart.com',
    'inurl:/products/ ("scent booster" OR "laundry perfume" OR "fabric wash") -site:amazon.com -site:target.com',
    'inurl:/collections/ ("eco laundry" OR "plant-based laundry" OR "non-toxic laundry") -site:amazon.com -site:grove.co',
    'inurl:/products/ ("baby laundry detergent" OR "pet laundry" OR "luxury laundry") -site:amazon.com -site:walmart.com',
    '"laundry pods" "Add to cart" "plant-based" -site:amazon.com -site:walmart.com -site:target.com',
    '"dishwasher tablets" "Add to cart" "plastic-free" -site:amazon.com -site:walmart.com',
  ];
  // Rotate 4 queries per run based on current day-of-year so repeated syncs keep discovering fresh D2C brands
  const dayOffset = Math.floor(Date.now() / 86_400_000) % queryPool.length;
  const queries = [0, 1, 2, 3].map((i) => queryPool[(dayOffset + i) % queryPool.length]);

  const candidateDomains = new Set<string>();
  const errors: string[] = [];

  // 1. Prioritize live un-probed D2C household-care & luxury-scent storefronts
  const existingDoms = new Set(
    (
      await pool.query<{ normalized_domain: string | null }>(
        "SELECT normalized_domain FROM brands WHERE workspace_id = $1 AND normalized_domain IS NOT NULL",
        [workspaceId],
      )
    ).rows.map((r) => r.normalized_domain || ''),
  );
  for (const seed of INDEPENDENT_D2C_SEEDS) candidateDomains.add(seed);

  // 2. Expand with SearXNG discovery hits filtered strictly for relevant product pages
  for (const q of queries) {
    try {
      const hits = await searchSearxng(q, 10);
      for (const hit of hits) {
        const hay = `${hit.title} ${hit.content}`.toLowerCase();
        if (!/(laundry|detergent|dishwasher|scent\s*booster|pods?|pacs?|sheets?)/i.test(hay)) continue;
        const dom = normalizeDomain(hit.url);
        if (dom && !isNonBrandDirectoryHost(dom)) {
          candidateDomains.add(dom);
        }
      }
    } catch (e) {
      errors.push(`SearXNG 辅助检索提示 (${q.slice(0, 24)}): ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  const pending = [...candidateDomains].filter(dom => !existingDoms.has(dom));
  let excludedGiants = 0;
  const batch = await scanCandidates(pool, workspaceId, 'SHOPIFY_STOREFRONT_PROBE', pending, maxDomains, errors,
    dom => ({ key: dom, name: dom }), async dom => {
      const outcome = await probeStorefrontDomain(pool, workspaceId, dom, { discoverySource: 'SHOPIFY_STOREFRONT_PROBE' });
      if (!outcome) return;
      if (outcome.excludedGiant || outcome.icpSegment === 'REJECTED') {
        excludedGiants++;
        return;
      }
      return { id: outcome.brandId, created: outcome.created };
    });
  batch.skipped += candidateDomains.size - pending.length;
  return { ...batch, discovered: candidateDomains.size, qualified: batch.brandIds.length, excludedGiants, errors };
}
