import type pg from 'pg';
import { mapWithConcurrency } from '../lib/concurrency.ts';
import {
  detectCategoriesFromText,
  detectGiantParent,
  detectIndustrialCleaningEntity,
  detectSelfManufacturer,
  detectWholesaleBuyerEntity,
  normalizeCompanyName,
  parsePackCountAndUnitPrice,
  upsertBrandEntity,
  upsertSignal,
  upsertSku,
} from '../lib/entity-gate.ts';
import { resolveEntityWebsiteAndLinkedin } from '../lib/entity-resolver.ts';
import { safePublicFetch, searchSearxng } from '../lib/ssrf.ts';
import { probeStorefrontDomain } from './shopify-probe.ts';

interface RetailHitCandidate {
  brandName: string;
  channel: string;
  url: string;
  snippet: string;
  sampleSkuTitle?: string;
  samplePriceUsd?: number | null;
}

const SKIP_GENERIC_COLLECTION_SLUGS = new Set([
  'grove-co', 'grove', '20-mule-team', 'method', 'mrs-meyers', 'seventh-generation',
  'seventh-generation-baby', 'biobag', 'natracare', 'yes-to', 'lovability', 'avanchy',
  'ultima-replenisher', 'loli-beauty', 'rms', 'omni-biotic', 'gear-hugger',
  'the-honest-kitchen', 'instant-plant-food', 'plant-people', 'pure-sense', 'eo-products',
]);

function formatBrandSlug(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

async function discoverGroveCatalogDirect(): Promise<RetailHitCandidate[]> {
  const out: RetailHitCandidate[] = [];
  try {
    const indexRes = await safePublicFetch('https://www.grove.co/sitemap.xml', { timeoutMs: 10_000, accept: 'application/xml,text/xml' });
    if (indexRes.status !== 200) return out;

    const colSitemaps = [...indexRes.body.matchAll(/<loc>(https:\/\/www\.grove\.co\/sitemap_collections[^<]+)<\/loc>/gi)]
      .map((m) => m[1].replace(/&amp;/g, '&'));
    const prodSitemaps = [...indexRes.body.matchAll(/<loc>(https:\/\/www\.grove\.co\/sitemap_products_[^<]+)<\/loc>/gi)]
      .map((m) => m[1].replace(/&amp;/g, '&'));

    // 1. Pull real product titles from Grove product sitemaps (up to 6 shards) to match laundry/dish brands
    const productUrls: Array<{ loc: string; title: string }> = [];
    for (const pUrl of prodSitemaps.slice(0, 6)) {
      const pRes = await safePublicFetch(pUrl, { timeoutMs: 10_000, maxBytes: 4 * 1024 * 1024 }).catch(() => null);
      if (!pRes || pRes.status !== 200) continue;
      for (const m of pRes.body.matchAll(/<url>([\s\S]*?)<\/url>/gi)) {
        const loc = m[1].match(/<loc>(.*?)<\/loc>/)?.[1] || '';
        const title = m[1].match(/<image:title>(.*?)<\/image:title>/)?.[1] || '';
        if (/\b(laundry|dishwasher|detergent|fabric\s*softener|scent\s*booster|stain\s*remover|dish\s*soap|dryer\s*sheet|room\s*spray|linen\s*spray)\b/i.test(`${loc} ${title}`)) {
          productUrls.push({ loc, title });
        }
      }
    }

    // 2. Pull brand collections (`collections/brand-*`) from Grove collections sitemaps
    for (const cUrl of colSitemaps.slice(0, 2)) {
      const cRes = await safePublicFetch(cUrl, { timeoutMs: 10_000, maxBytes: 3 * 1024 * 1024 }).catch(() => null);
      if (!cRes || cRes.status !== 200) continue;
      for (const m of cRes.body.matchAll(/<loc>(https:\/\/www\.grove\.co\/collections\/brand-([^<]+))<\/loc>/gi)) {
        const url = m[1];
        const slug = m[2].toLowerCase();
        if (slug.length < 3 || SKIP_GENERIC_COLLECTION_SLUGS.has(slug)) continue;
        const brandName = formatBrandSlug(slug);
        if (detectGiantParent(brandName).isGiant) continue;

        const slugRe = new RegExp(`(?:^|[-/])${slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[-/]|$)`, 'i');
        const matchingProds = productUrls.filter((p) => slugRe.test(p.loc));
        const snippet = matchingProds.length
          ? `Grove Collaborative 在架商品：${matchingProds.slice(0, 3).map((p) => p.title).join('；')}`
          : `Grove Collaborative 精品环保洗护合作独立品牌：${brandName}`;

        if (
          matchingProds.length > 0 ||
          /(laundry|dishwasher|fresh-wave|grab-green|koala-eco|oxyfresh|attitude|meliora|kind-laundry|tru-earth|unscented|ecover-zero|blueland|dropps|branch-basics|mollys-suds)/i.test(slug)
        ) {
          out.push({
            brandName,
            channel: 'Grove Collaborative',
            url,
            snippet,
          });
        }
      }
    }
  } catch {
    // fallback cleanly
  }
  return out;
}

async function discoverPackageFreeCatalogDirect(): Promise<RetailHitCandidate[]> {
  const out: RetailHitCandidate[] = [];
  try {
    const res = await safePublicFetch('https://packagefreeshop.com/products.json?limit=250', {
      timeoutMs: 10_000,
      accept: 'application/json',
    });
    if (res.status !== 200 || !res.body.trim().startsWith('{')) return out;
    const json = JSON.parse(res.body) as {
      products?: Array<{ title?: string; vendor?: string; handle?: string; product_type?: string; variants?: Array<{ price?: string | number }> }>;
    };
    for (const p of json.products || []) {
      const vendor = String(p.vendor || '').trim();
      const title = String(p.title || '').trim();
      if (!vendor || vendor.length < 3 || /^package free$/i.test(vendor)) continue;
      if (!/laundry|dishwasher|detergent|pod|tablet|sheet|soap|clean|stain/i.test(`${title} ${p.product_type || ''}`)) continue;
      if (detectGiantParent(vendor).isGiant || detectSelfManufacturer(vendor).isSelfMfg) continue;

      const rawPrice = Number(p.variants?.[0]?.price ?? 0);
      const key = vendor.toLowerCase();
      if (!out.some((x) => x.brandName.toLowerCase() === key)) {
        out.push({
          brandName: vendor,
          channel: 'Package Free Marketplace',
          url: `https://packagefreeshop.com/products/${p.handle || ''}`,
          snippet: `Package Free 无塑环保零售平台在售：${title} (品牌商: ${vendor})`,
          sampleSkuTitle: title,
          samplePriceUsd: Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : null,
        });
      }
    }
  } catch {
    // optional multi-brand marketplace
  }
  return out;
}

async function discoverOpenProductsFactsRetailBrands(): Promise<RetailHitCandidate[]> {
  const out: RetailHitCandidate[] = [];
  for (const term of ['laundry pods', 'dishwasher tablets', 'laundry detergent sheets', 'dishwasher pods']) {
    try {
      const res = await safePublicFetch(
        `https://world.openproductsfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(term)}&search_simple=1&action=process&json=1&page_size=25`,
        { timeoutMs: 8000, accept: 'application/json' },
      );
      if (res.status !== 200 || !res.body.trim().startsWith('{')) continue;
      const data = JSON.parse(res.body) as {
        products?: Array<{
          brands?: string;
          product_name?: string;
          url?: string;
          code?: string;
          countries_tags?: string[];
        }>;
      };
      for (const p of data.products || []) {
        const brandRaw = String(p.brands || '').split(',')[0]?.trim();
        const prodName = String(p.product_name || '').trim();
        if (!brandRaw || brandRaw.length < 3 || /^[\d?]+$/.test(brandRaw)) continue;
        const countries = (p.countries_tags || []).join(' ');
        if (countries && !/united-states|canada|united-kingdom|australia/i.test(countries)) continue;
        if (detectGiantParent(brandRaw).isGiant || detectSelfManufacturer(brandRaw).isSelfMfg) continue;

        const key = brandRaw.toLowerCase();
        if (!out.some((x) => x.brandName.toLowerCase() === key)) {
          out.push({
            brandName: brandRaw,
            channel: 'Open Products Facts Retail',
            url: p.url || `https://world.openproductsfacts.org/product/${p.code || ''}`,
            snippet: `线下商超零售条码库实录 (${countries || 'US/Global'})：${prodName || term} (品牌: ${brandRaw})`,
          });
        }
      }
    } catch {
      // ignore timeout
    }
  }
  return out;
}

async function discoverVitacostRetailDirect(): Promise<RetailHitCandidate[]> {
  const out: RetailHitCandidate[] = [];
  for (const col of ['laundry', 'dishwashing', 'cleaning', 'home-fragrance', 'household-supplies']) {
    try {
      const res = await safePublicFetch(`https://www.vitacost.com/collections/${col}/products.json?limit=250`, {
        timeoutMs: 10_000,
        accept: 'application/json',
      });
      if (res.status !== 200 || !res.body.trim().startsWith('{')) continue;
      const json = JSON.parse(res.body) as {
        products?: Array<{ vendor?: string; title?: string; handle?: string; product_type?: string; variants?: Array<{ price?: string | number }> }>;
      };
      for (const p of json.products || []) {
        const vendor = String(p.vendor || '').trim();
        const title = String(p.title || '').trim();
        if (!vendor || vendor.length < 3 || /^vitacost$/i.test(vendor)) continue;
        // On broader cleaning/home collections require clear laundry/dish/fabric/home-scent fit
        if (
          !['laundry', 'dishwashing'].includes(col) &&
          !/\b(laundry|dish|dishwasher|detergent|fabric|linen|scent|room\s*spray|diffuser|stain|softener)\b/i.test(
            `${title} ${p.product_type || ''}`,
          )
        ) {
          continue;
        }
        if (detectGiantParent(vendor).isGiant || detectSelfManufacturer(vendor).isSelfMfg || detectIndustrialCleaningEntity(vendor, title).isIndustrial) {
          continue;
        }
        const rawPrice = Number(p.variants?.[0]?.price ?? 0);
        const key = vendor.toLowerCase();
        if (!out.some((x) => x.brandName.toLowerCase() === key)) {
          out.push({
            brandName: vendor,
            channel: 'Vitacost (Kroger Retail)',
            url: `https://www.vitacost.com/products/${p.handle || ''}`,
            snippet: `Kroger 旗下 Vitacost 全国商超平台在售家用${col}商品：${title} (品牌: ${vendor})`,
            sampleSkuTitle: title,
            samplePriceUsd: Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : null,
          });
        }
      }
    } catch {
      // ignore timeout
    }
  }
  return out;
}

async function discoverIherbHouseholdDirect(): Promise<RetailHitCandidate[]> {
  const out: RetailHitCandidate[] = [];
  const prefixStop = new Set(['if', 'the', 'beyond', 'a', 'an', 'new', 'pure', 'eco']);
  const shardBase = Math.floor(Date.now() / 86_400_000) % 4;
  for (const shard of [shardBase, (shardBase + 1) % 6, (shardBase + 2) % 6]) {
    try {
      const res = await safePublicFetch(`https://www.iherb.com/sitemaps/products-0-www-${shard}.xml`, {
        timeoutMs: 12_000,
        maxBytes: 12 * 1024 * 1024,
        accept: 'application/xml,text/xml',
      });
      if (res.status !== 200) continue;
      for (const m of res.body.matchAll(/<loc>(https:\/\/www\.iherb\.com\/pr\/([^/<]+)\/\d+)<\/loc>/gi)) {
        const url = m[1];
        const slug = m[2].toLowerCase();
        if (!/(laundry-detergent|dishwasher-detergent|laundry-pods|dishwasher-pods|detergent-sheets|laundry-sheets|scent-booster|laundry-soap)/.test(slug)) {
          continue;
        }
        const words = slug.split('-');
        let brandWords = words.slice(0, 2);
        if (prefixStop.has(words[0])) brandWords = words.slice(0, 3);
        // Stop before product descriptor tokens
        const descIdx = brandWords.findIndex((w, i) => i > 0 && /^(laundry|dishwasher|automatic|concentrated|3x|baby|ultra|liquid|powder|pods|detergent|natural)$/i.test(w));
        if (descIdx > 0) brandWords = brandWords.slice(0, descIdx);
        const brandName = formatBrandSlug(brandWords.join('-'));
        if (!brandName || brandName.length < 4) continue;
        if (detectGiantParent(brandName).isGiant || detectSelfManufacturer(brandName).isSelfMfg) continue;

        const key = brandName.toLowerCase();
        if (!out.some((x) => x.brandName.toLowerCase() === key)) {
          out.push({
            brandName,
            channel: 'iHerb Global Retail',
            url,
            snippet: `iHerb 全球零售渠道在售家用洗涤品牌商品：${slug.replace(/-/g, ' ')}`,
          });
        }
      }
    } catch {
      // ignore oversized or timeout shard
    }
  }
  return out;
}

export async function runSpecialtyRetailSync(
  pool: pg.Pool,
  workspaceId: string,
  maxBrands = 24,
): Promise<{ discovered: number; qualified: number; excludedGiants: number; brandIds: string[]; errors: string[] }> {
  const byBrand = new Map<string, RetailHitCandidate>();
  const errors: string[] = [];

  // 1. Direct HTTPS Vitacost (Kroger) + iHerb + Grove + Package Free + OpenProductsFacts Catalogs
  const [vitacostCandidates, iherbCandidates, groveCandidates, pkgFreeCandidates, opfCandidates] = await Promise.all([
    discoverVitacostRetailDirect(),
    discoverIherbHouseholdDirect(),
    discoverGroveCatalogDirect(),
    discoverPackageFreeCatalogDirect(),
    discoverOpenProductsFactsRetailBrands(),
  ]);
  for (const cand of [...vitacostCandidates, ...iherbCandidates, ...pkgFreeCandidates, ...opfCandidates, ...groveCandidates]) {
    const key = normalizeCompanyName(cand.brandName);
    if (key && !byBrand.has(key)) byBrand.set(key, cand);
  }

  // 2. Best-effort SearXNG supplement for Thrive Market & Target Clean
  for (const item of [
    { channel: 'Thrive Market', hostMatch: /thrivemarket\.com/i, q: 'site:thrivemarket.com "laundry" OR "dishwasher" pods OR detergent' },
    { channel: 'Target Clean Home', hostMatch: /target\.com/i, q: 'site:target.com "plant-based" "laundry pods" OR "laundry sheets" -tide -gain' },
  ]) {
    try {
      const hits = await searchSearxng(item.q, 8);
      for (const hit of hits) {
        if (!item.hostMatch.test(hit.url)) continue;
        const brandSlug = hit.url.match(/\/brand\/([a-z0-9-]+)/i)?.[1];
        const brandName = brandSlug
          ? formatBrandSlug(brandSlug)
          : hit.title.replace(/\s*[-|–—]\s*(?:Grove Collaborative|Thrive Market|Target).*$/i, '').split(/\b(?:laundry|dishwasher|detergent|pods?|pacs?|sheets?)\b/i)[0].trim();
        if (!brandName || !/^[a-zA-Z0-9][a-zA-Z0-9\s.'&’-]{2,40}$/.test(brandName)) continue;
        const key = brandName.toLowerCase();
        if (!byBrand.has(key)) {
          byBrand.set(key, { brandName, channel: item.channel, url: hit.url, snippet: `${hit.title} — ${hit.content}` });
        }
      }
    } catch (e) {
      errors.push(`${item.channel}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // Skip brands already discovered via SPECIALTY_RETAIL_DIRECTORY so repeated runs increment cleanly
  const existingNames = new Set(
    (
      await pool.query<{ canonical_name: string }>(
        "SELECT canonical_name FROM brands WHERE workspace_id = $1 AND 'SPECIALTY_RETAIL_DIRECTORY' = ANY(discovery_sources)",
        [workspaceId],
      )
    ).rows.map((r) => normalizeCompanyName(r.canonical_name)),
  );
  const candidates = [...byBrand.values()].filter((c) => !existingNames.has(normalizeCompanyName(c.brandName)));
  const batch = (candidates.length ? candidates : [...byBrand.values()]).slice(0, maxBrands);

  let discovered = 0;
  let qualified = 0;
  let excludedGiants = 0;
  const brandIds: string[] = [];

  await mapWithConcurrency(batch, 4, async (cand) => {
    try {
      discovered++;
      const giant = detectGiantParent(cand.brandName);
      const selfMfg = detectSelfManufacturer(cand.brandName);
      const industrial = detectIndustrialCleaningEntity(cand.brandName, cand.snippet);
      if (giant.isGiant || selfMfg.isSelfMfg || industrial.isIndustrial) {
        await upsertBrandEntity(pool, workspaceId, {
          canonicalName: cand.brandName,
          parentCompany: giant.parent,
          icpSegment: giant.isGiant ? 'EXCLUDED_GIANT' : selfMfg.isSelfMfg ? 'SELF_MANUFACTURER' : 'REJECTED',
          discoverySource: 'SPECIALTY_RETAIL_DIRECTORY',
          metadata: selfMfg.isSelfMfg
            ? { exclusion_reason: selfMfg.reason }
            : industrial.isIndustrial
              ? { exclusion_reason: industrial.reason }
              : {},
        });
        excludedGiants++;
        return;
      }

      const wholesaleCls = detectWholesaleBuyerEntity(cand.brandName, cand.snippet);
      const links = await resolveEntityWebsiteAndLinkedin(cand.brandName, 'home cleaning');
      const cats = detectCategoriesFromText(cand.snippet);

      let probed = null;
      if (links.domain) {
        try {
          probed = await probeStorefrontDomain(pool, workspaceId, links.domain, {
            discoverySource: 'SPECIALTY_RETAIL_DIRECTORY',
            hintBrandName: cand.brandName,
            icpSegmentHint: wholesaleCls.isBuyer ? 'B_DISTRIBUTOR' : undefined,
          });
        } catch {
          // storefront probe optional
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
              canonicalName: cand.brandName,
              domain: links.domain,
              website: links.website,
              linkedinUrl: links.linkedinUrl,
              icpSegment: wholesaleCls.isBuyer ? 'B_DISTRIBUTOR' : cats.length ? 'A1_NATIVE' : 'A2_ADJACENT',
              categories: cats,
              discoverySource: 'SPECIALTY_RETAIL_DIRECTORY',
              metadata: { specialty_channel: cand.channel },
            })
          ).id;

      if (cand.sampleSkuTitle) {
        const { packCount, pricePerUnit } = parsePackCountAndUnitPrice(cand.sampleSkuTitle, cand.samplePriceUsd ?? null);
        await upsertSku(pool, workspaceId, brandId, {
          channel: 'RETAIL',
          externalSkuId: `retail:${cand.channel}:${cand.sampleSkuTitle.toLowerCase().slice(0, 60)}`,
          category: cats[0] || 'ADJACENT_HOME_CARE',
          title: cand.sampleSkuTitle,
          packCount,
          priceUsd: cand.samplePriceUsd ?? null,
          pricePerUnit,
          productUrl: cand.url,
          rawAttributes: { retail_channel: cand.channel },
        });
      }

      await upsertSignal(pool, workspaceId, brandId, {
        signalType: 'SPECIALTY_RETAIL_STOCKED',
        trustTier: 'STRUCTURED_FACT',
        severityScore: 15,
        sampleSize: 1,
        headline: `已入驻北美主流环保渠道 ${cand.channel}，具备稳定零售动销与支付体量`,
        summary: cand.snippet.slice(0, 400),
        verbatimQuotes: [{ quote: cand.snippet.slice(0, 300), url: cand.url }],
        sourceConnectorType: 'SPECIALTY_RETAIL_DIRECTORY',
        sourceUrl: cand.url,
        dedupKey: `retail:${cand.channel}:${normalizeCompanyName(cand.brandName)}`,
      });

      qualified++;
      brandIds.push(brandId);
    } catch (e) {
      errors.push(`${cand.brandName}: ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  return { discovered, qualified, excludedGiants, brandIds, errors };
}
