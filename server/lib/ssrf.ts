import { AsyncLocalStorage } from 'node:async_hooks';
import { BlockList, isIP } from 'node:net';
import { lookup } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';
import { getConfig } from '../config.ts';
import { Semaphore, TtlLruCache, withTimeout } from './concurrency.ts';
import { searchKeenable } from './keenable.ts';

// Reusable keep-alive agents eliminate redundant TCP + TLS handshakes when probing multiple paths on the same brand
const HTTP_AGENT = new http.Agent({ keepAlive: true, maxSockets: 48, keepAliveMsecs: 15_000 });
const HTTPS_AGENT = new https.Agent({ keepAlive: true, maxSockets: 48, keepAliveMsecs: 15_000 });

const DNS_CACHE_TTL_MS = 5 * 60_000;
const dnsCache = new TtlLruCache<string, Array<{ address: string; family: number }>>(2000, DNS_CACHE_TTL_MS);
const fetchCache = new TtlLruCache<string, SafeFetchResult>(280, 5 * 60_000);
const inflightFetches = new Map<string, Promise<SafeFetchResult>>();
const aisaSearchSem = new Semaphore(4);
const inflightSearches = new Map<string, Promise<SearxngHit[]>>();

const BLOCKED_NETS = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4], ['255.255.255.255', 32],
] as const) {
  BLOCKED_NETS.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128], ['::1', 128], ['64:ff9b::', 96], ['100::', 64], ['2001:db8::', 32],
  ['fc00::', 7], ['fe80::', 10], ['ff00::', 8],
] as const) {
  BLOCKED_NETS.addSubnet(net, prefix, 'ipv6');
}

const DEFAULT_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function isBlockedIp(addr: string): boolean {
  const clean = String(addr || '').split('%')[0];
  const family = isIP(clean);
  if (!family) return true;
  if (family === 6) {
    const v4 = clean.match(/^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/i);
    if (v4) return isBlockedIp(v4[1]);
  }
  return BLOCKED_NETS.check(clean, family === 4 ? 'ipv4' : 'ipv6');
}

export function validatePublicUrl(raw: string): URL {
  const url = new URL(raw);
  const host = url.hostname.toLowerCase();
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    !host.includes('.') ||
    isIP(host) ||
    host.startsWith('[') ||
    /\.(localhost|local|internal|test|invalid|example)$/i.test(host)
  ) {
    throw new Error(`Blocked non-public URL: ${raw}`);
  }
  url.hash = '';
  return url;
}

export async function resolveSafeRecords(hostname: string) {
  const key = hostname.toLowerCase();
  const cached = dnsCache.get(key);
  if (cached) return cached;

  const records = await withTimeout(
    lookup(key, { all: true, verbatim: true }),
    4_000,
    `dns:${key}`,
  );
  if (!records.length) throw new Error(`DNS returned no records for ${hostname}`);
  for (const r of records) {
    if (isBlockedIp(r.address)) {
      throw new Error(`Blocked private/reserved IP ${r.address} for ${hostname}`);
    }
  }
  const sorted = records.sort((a, b) => (isIP(a.address) === 4 ? 0 : 1) - (isIP(b.address) === 4 ? 0 : 1));
  dnsCache.set(key, sorted);
  return sorted;
}

function decompressBody(buf: Buffer, encodingHeader: string | undefined): Buffer {
  const enc = String(encodingHeader || '').toLowerCase();
  if (enc.includes('br')) return brotliDecompressSync(buf);
  if (enc.includes('gzip')) return gunzipSync(buf);
  if (enc.includes('deflate')) return inflateSync(buf);
  return buf;
}

export interface SafeFetchResult {
  status: number;
  finalUrl: string;
  contentType: string;
  body: string;
}

export async function safePublicFetch(
  inputUrl: string,
  {
    timeoutMs = 9000,
    maxBytes = 2 * 1024 * 1024,
    accept = 'application/json,text/html,text/plain,*/*',
    bypassCache = false,
  } = {},
): Promise<SafeFetchResult> {
  const initial = validatePublicUrl(inputUrl);
  const cacheKey = `${initial.href}::${accept}`;
  if (!bypassCache) {
    const cached = fetchCache.get(cacheKey);
    if (cached) return cached;
    const inflight = inflightFetches.get(cacheKey);
    if (inflight) return inflight;
  }

  const runFetch = async (): Promise<SafeFetchResult> => {
    let current = initial;
    // Enforce a hard total wall-clock budget across all hops & DNS records so stalled hosts never hang for 80-160s
    const deadlineAt = Date.now() + Math.max(timeoutMs, Math.min(timeoutMs * 2, 22_000));

    for (let hop = 0; hop <= 3; hop++) {
      const remainingTotal = deadlineAt - Date.now();
      if (remainingTotal <= 250) throw new Error(`Total fetch deadline exceeded for ${inputUrl}`);

      const records = await resolveSafeRecords(current.hostname);
      const transport = current.protocol === 'https:' ? https : http;
      const agent = current.protocol === 'https:' ? HTTPS_AGENT : HTTP_AGENT;
      let redirectLocation: string | null = null;
      let lastErr: Error | null = null;

      // Try at most 2 IP records (e.g. primary IPv4 + fallback) instead of iterating 8+ dead CDN IPs
      for (const rec of records.slice(0, 2)) {
        const hopTimeout = Math.max(1200, Math.min(timeoutMs, deadlineAt - Date.now()));
        if (hopTimeout <= 250) break;
        try {
          const res = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; raw: Buffer }>((resolve, reject) => {
            const family = isIP(rec.address) === 6 ? 6 : 4;
            let settled = false;
            const finish = (err: unknown, val?: { status: number; headers: http.IncomingHttpHeaders; raw: Buffer }) => {
              if (settled) return;
              settled = true;
              clearTimeout(wallTimer);
              if (err) reject(err);
              else resolve(val!);
            };

            const req = transport.request(
              {
                agent,
                protocol: current.protocol,
                hostname: current.hostname,
                port: current.protocol === 'https:' ? 443 : 80,
                path: `${current.pathname}${current.search}`,
                method: 'GET',
                headers: {
                  'User-Agent': DEFAULT_UA,
                  Accept: accept,
                  'Accept-Encoding': 'gzip, deflate, br',
                  'Accept-Language': 'en-US,en;q=0.9',
                },
                lookup: (_host, opts, cb) => {
                  if (opts?.all) cb(null, [{ address: rec.address, family }]);
                  else cb(null, rec.address, family);
                },
              },
              async (resp) => {
                const status = resp.statusCode || 0;
                if ([301, 302, 303, 307, 308].includes(status) && resp.headers.location) {
                  resp.resume();
                  redirectLocation = resp.headers.location;
                  finish(null, { status, headers: resp.headers, raw: Buffer.alloc(0) });
                  return;
                }
                try {
                  const chunks: Buffer[] = [];
                  let total = 0;
                  for await (const chunk of resp) {
                    total += chunk.length;
                    if (total > maxBytes) {
                      resp.destroy();
                      finish(new Error(`Response exceeded ${maxBytes} bytes`));
                      return;
                    }
                    chunks.push(chunk as Buffer);
                  }
                  finish(null, { status, headers: resp.headers, raw: Buffer.concat(chunks) });
                } catch (e) {
                  finish(e);
                }
              },
            );

            const wallTimer = setTimeout(() => {
              req.destroy(new Error(`Wall-clock timeout fetching ${current.href}`));
            }, hopTimeout);
            wallTimer.unref?.();

            req.setTimeout(hopTimeout, () => {
              req.destroy(new Error(`Timeout fetching ${current.href}`));
            });
            req.on('error', (err) => finish(err));
            req.end();
          });

          if (redirectLocation) {
            current = validatePublicUrl(new URL(redirectLocation, current.href).href);
            break;
          }

          const decoded = decompressBody(res.raw, res.headers['content-encoding']);
          const result: SafeFetchResult = {
            status: res.status,
            finalUrl: current.href,
            contentType: String(res.headers['content-type'] || ''),
            body: decoded.toString('utf8'),
          };
          // Cache successful 2xx HTML/JSON payloads under 600KB so resolver + storefront probe + audit never triple-fetch
          if (!bypassCache && res.status >= 200 && res.status < 300 && result.body.length <= 600_000) {
            fetchCache.set(cacheKey, result);
          }
          return result;
        } catch (err) {
          lastErr = err instanceof Error ? err : new Error(String(err));
        }
      }

      if (redirectLocation) continue;
      throw lastErr || new Error(`Failed to fetch ${current.href}`);
    }
    throw new Error(`Too many redirects for ${inputUrl}`);
  };

  if (bypassCache) return runFetch();
  const p = runFetch().finally(() => {
    if (inflightFetches.get(cacheKey) === p) inflightFetches.delete(cacheKey);
  });
  inflightFetches.set(cacheKey, p);
  return p;
}

export interface SearxngHit {
  title: string;
  url: string;
  content: string;
}

export interface SearchProviderRuntimeConfig {
  aisaSearchFn?: (query: string, limit: number) => Promise<SearxngHit[]>;
  keenableApiKey?: string;
}

const searchRuntimeAls = new AsyncLocalStorage<SearchProviderRuntimeConfig>();
let defaultSearchRuntimeCfg: SearchProviderRuntimeConfig = {};

/** Update default runtime search config loaded from workspace connectors. */
export function configureSearchRuntime(cfg: SearchProviderRuntimeConfig): void {
  defaultSearchRuntimeCfg = { ...cfg };
}

/** Run an async operation with workspace-isolated search provider credentials (prevents multi-tenant cross-talk). */
export function runWithSearchRuntime<T>(cfg: SearchProviderRuntimeConfig, fn: () => Promise<T>): Promise<T> {
  return searchRuntimeAls.run({ ...cfg }, fn);
}

function getActiveSearchRuntime(): SearchProviderRuntimeConfig {
  return searchRuntimeAls.getStore() ?? defaultSearchRuntimeCfg;
}

const MAX_SEARCH_CACHE_ENTRIES = 500;
const SEARCH_CACHE_TTL_MS = 15 * 60_000;
const searxngCache = new Map<string, { ts: number; hits: SearxngHit[] }>();
let searxngQueue: Promise<unknown> = Promise.resolve();
let lastSearxngCallAt = 0;
let searxngUnreachableUntil = 0;
const SEARXNG_PACE_MS = 1100;

function setSearchCache(key: string, hits: SearxngHit[]): void {
  const now = Date.now();
  if (searxngCache.size >= MAX_SEARCH_CACHE_ENTRIES) {
    for (const [k, v] of searxngCache) {
      if (now - v.ts >= SEARCH_CACHE_TTL_MS || searxngCache.size >= MAX_SEARCH_CACHE_ENTRIES) {
        searxngCache.delete(k);
        if (searxngCache.size < Math.floor(MAX_SEARCH_CACHE_ENTRIES * 0.8)) break;
      }
    }
  }
  searxngCache.set(key, { ts: now, hits });
}

/**
 * Precision-preserving tiered routing classifier:
 * High-precision executive / LinkedIn / email / trademark / customs queries MUST hit AIsa Google SERP first
 * for maximum accuracy; broad discovery queries (including job hiring / market discovery) try free local
 * SearXNG first and auto-escalate to AIsa only on low recall.
 */
export function isHighPrecisionSearchQuery(query: string): boolean {
  const q = String(query || '').trim();
  if (!q) return false;
  return (
    /site:(?:linkedin\.com|importyeti\.com|trademarkia\.com)/i.test(q) ||
    /"@[a-z0-9.-]+"/i.test(q) ||
    /\b(?:PR Newswire|Business Wire)\b/i.test(q)
  );
}

/**
 * Unified Web Search Dispatcher (decoupled lanes + in-flight dedup):
 * - Local SearXNG calls remain paced behind `searxngQueue` so self-hosted engines never rate-limit.
 * - Paid AIsa Google SERP calls run on an independent bounded semaphore (`aisaSearchSem`, 4 concurrent)
 *   so they are NEVER blocked behind local SearXNG's 1.1s throttle!
 */
export async function searchSearxng(query: string, limit = 15): Promise<SearxngHit[]> {
  const cacheKey = `${query}::${limit}`;
  const cached = searxngCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < SEARCH_CACHE_TTL_MS) {
    return cached.hits;
  }

  const existingInflight = inflightSearches.get(cacheKey);
  if (existingInflight) return existingInflight;

  const fetchLocalSearxngOnce = async (extraParams = ''): Promise<{
    hits: SearxngHit[];
    unresponsive: Array<[string, string]>;
  }> => {
    const waitMs = Math.max(0, lastSearxngCallAt + SEARXNG_PACE_MS - Date.now());
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
    lastSearxngCallAt = Date.now();

    const { searchBaseUrl } = getConfig();
    const endpoint = `${searchBaseUrl}/search?q=${encodeURIComponent(query)}&format=json${extraParams}`;
    const res = await fetch(endpoint, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`SearXNG HTTP ${res.status}`);
    const data = (await res.json()) as {
      results?: Array<{ title?: string; url?: string; content?: string }>;
      unresponsive_engines?: Array<[string, string]>;
    };
    const hits = (data.results || [])
      .filter((r) => typeof r.url === 'string' && r.url.startsWith('http'))
      .slice(0, limit)
      .map((r) => ({
        title: String(r.title || '').trim(),
        url: String(r.url || '').trim(),
        content: String(r.content || '').trim(),
      }));
    return { hits, unresponsive: data.unresponsive_engines || [] };
  };

  const tryLocalSearxng = (): Promise<SearxngHit[]> => {
    if (Date.now() < searxngUnreachableUntil) {
      return Promise.resolve([]);
    }
    const queued = searxngQueue.then(async () => {
      if (Date.now() < searxngUnreachableUntil) return [];
      try {
        let out = await fetchLocalSearxngOnce('');
        if (out.hits.length === 0) {
          out = await fetchLocalSearxngOnce('&engines=bing');
        }
        if (out.hits.length === 0 && out.unresponsive.length >= 2) {
          return [];
        }
        return out.hits;
      } catch {
        // Back off 2 minutes when self-hosted SearXNG container is offline/unreachable
        searxngUnreachableUntil = Date.now() + 2 * 60_000;
        return [];
      }
    }, () => [] as SearxngHit[]);
    searxngQueue = queued.catch(() => undefined);
    return queued;
  };

  const runTask = async (): Promise<SearxngHit[]> => {
    const runtime = getActiveSearchRuntime();
    const cfg = getConfig();
    const effectiveKeenableKey = (runtime.keenableApiKey || cfg.keenableApiKey || '').trim();
    const highPrecision = isHighPrecisionSearchQuery(query);
    const isLinkedinQuery = /\bsite:[^\s]*linkedin\.com\b/i.test(query);

    if (highPrecision) {
      // High-precision path:
      // 1) Try free Keenable first when authenticated key is set (or for non-LinkedIn public queries)
      let keenableHits: SearxngHit[] = [];
      if (effectiveKeenableKey || !isLinkedinQuery) {
        const kRes = await searchKeenable(query, limit, { apiKey: effectiveKeenableKey });
        keenableHits = kRes.hits;
        const minAccept = isLinkedinQuery ? Math.min(2, limit) : Math.min(2, limit);
        if (keenableHits.length >= minAccept) {
          setSearchCache(cacheKey, keenableHits);
          return keenableHits;
        }
      }

      // 2) Escalate to paid AIsa Google SERP on low recall so LinkedIn / ImportYeti / Trademarkia precision never drops
      if (runtime.aisaSearchFn) {
        const aisaHits = await aisaSearchSem
          .run(() => runtime.aisaSearchFn!(query, limit))
          .catch(() => []);
        if (aisaHits.length > 0) {
          setSearchCache(cacheKey, aisaHits);
          return aisaHits;
        }
      }

      if (keenableHits.length > 0) {
        setSearchCache(cacheKey, keenableHits);
        return keenableHits;
      }

      const localHits = await tryLocalSearxng();
      setSearchCache(cacheKey, localHits);
      return localHits;
    }

    // Broad discovery path:
    // 1) Free Keenable primary (100k/mo with API key, 10 RPS, <250ms; or keyless public tier)
    const kRes = await searchKeenable(query, limit, { apiKey: effectiveKeenableKey });
    if (kRes.hits.length >= Math.min(3, limit)) {
      setSearchCache(cacheKey, kRes.hits);
      return kRes.hits;
    }

    // 2) Local SearXNG secondary fallback (skipped immediately if container is offline)
    const localHits = await tryLocalSearxng();
    const freeBest = localHits.length > kRes.hits.length ? localHits : kRes.hits;
    if (freeBest.length >= Math.min(3, limit)) {
      setSearchCache(cacheKey, freeBest);
      return freeBest;
    }

    // 3) Paid AIsa Google SERP escalation only if both free engines yielded < 3 hits
    if (runtime.aisaSearchFn) {
      const aisaHits = await aisaSearchSem
        .run(() => runtime.aisaSearchFn!(query, limit))
        .catch(() => []);
      if (aisaHits.length > 0) {
        setSearchCache(cacheKey, aisaHits);
        return aisaHits;
      }
    }

    setSearchCache(cacheKey, freeBest);
    return freeBest;
  };

  const p = runTask().finally(() => {
    if (inflightSearches.get(cacheKey) === p) inflightSearches.delete(cacheKey);
  });
  inflightSearches.set(cacheKey, p);
  return p;
}

export function htmlToText(input: string): string {
  return String(input || '')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg)[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|section|article)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export interface HtmlMetadata {
  title: string;
  siteName: string;
  description: string;
  emails: string[];
  linkedinCompanyUrls: string[];
  linkedinPersonUrls: string[];
  myshopifyDomain: string;
  jsonLdObjects: Array<Record<string, unknown>>;
  reviewPlatform: string;
  reviewWidgetConfig: {
    yotpoAppKey?: string;
    okendoSubscriberId?: string;
    stampedStoreHash?: string;
    judgemeShopDomain?: string;
  };
  discoveredSubpaths: {
    contactPaths: string[];
    aboutPaths: string[];
  };
}

export function extractHtmlMetadata(html: string): HtmlMetadata {
  const titleRaw = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '';
  const ogSite =
    html.match(/<meta[^>]+property=["']og:site_name["'][^>]+content=["']([^"']*)["']/i)?.[1] ||
    html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+property=["']og:site_name["']/i)?.[1] ||
    '';
  const desc =
    html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)["']/i)?.[1] ||
    html.match(/<meta[^>]+content=["']([^"']*)["'][^>]+name=["']description["']/i)?.[1] ||
    '';

  const emails = new Set<string>();
  const isFakeOrAssetEmail = (addr: string) =>
    /^(example|your[-_.]?email|email|name|test|user|demo|placeholder|sample|noreply|no-reply)@/i.test(addr) ||
    /@(example\.|domain\.|email\.|test\.|sentry\.io|wixpress\.com|shopify\.com|klaviyo\.com|gorgias\.com|zendesk\.com)/i.test(addr) ||
    /\.(png|jpg|jpeg|svg|webp|gif|js|css|woff)$/i.test(addr);

  for (const m of html.matchAll(/mailto:([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})/gi)) {
    const addr = m[1].toLowerCase();
    if (!isFakeOrAssetEmail(addr)) emails.add(addr);
  }
  for (const m of html.matchAll(/\b([a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,})\b/g)) {
    const addr = m[1].toLowerCase();
    if (!isFakeOrAssetEmail(addr) && emails.size < 15) {
      emails.add(addr);
    }
  }

  const myshopifyDomain = html.match(/([a-z0-9-]+\.myshopify\.com)/i)?.[1]?.toLowerCase() || '';

  const linkedinCompanyUrls = new Set<string>();
  const linkedinPersonUrls = new Set<string>();
  for (const m of html.matchAll(/https?:\/\/(?:[a-z]+\.)?linkedin\.com\/company\/([a-z0-9_.-]+)/gi)) {
    const slug = m[1].replace(/\/+$/, '').toLowerCase();
    if (
      slug &&
      !/^\d+$/.test(slug) &&
      !/^(share|mycompany|linkedin|shopify|squarespace|wix|wordpress|woocommerce|bigcommerce|webflow|amazon|faire|facebook|meta|instagram|tiktok|youtube|twitter|pinterest|google|stripe|paypal|klaviyo|hubspot|zendesk)$/i.test(
        slug,
      )
    ) {
      linkedinCompanyUrls.add(`https://www.linkedin.com/company/${slug}`);
    }
  }
  for (const m of html.matchAll(/https?:\/\/(?:[a-z]+\.)?linkedin\.com\/in\/([a-z0-9_.-]+)/gi)) {
    const slug = m[1].replace(/\/+$/, '');
    if (slug && !/^(dir|search|pub)$/i.test(slug)) {
      linkedinPersonUrls.add(`https://www.linkedin.com/in/${slug}`);
    }
  }
  const jsonLdObjects: Array<Record<string, unknown>> = [];
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const parsed = JSON.parse(m[1].trim());
      if (Array.isArray(parsed)) {
        for (const item of parsed) if (item && typeof item === 'object') jsonLdObjects.push(item as Record<string, unknown>);
      } else if (parsed && typeof parsed === 'object') {
        jsonLdObjects.push(parsed as Record<string, unknown>);
      }
    } catch {
      // ignore malformed ld+json blocks
    }
  }

  let reviewPlatform = '';
  if (/judgeme|jdgm/i.test(html)) reviewPlatform = 'JUDGEME';
  else if (/okendo/i.test(html)) reviewPlatform = 'OKENDO';
  else if (/yotpo/i.test(html)) reviewPlatform = 'YOTPO';
  else if (/stamped\.io/i.test(html)) reviewPlatform = 'STAMPED';
  else if (/loox/i.test(html)) reviewPlatform = 'LOOX';

  const reviewWidgetConfig: HtmlMetadata['reviewWidgetConfig'] = {};
  const yotpoKey =
    html.match(/staticw2\.yotpo\.com\/([A-Za-z0-9]{20,48})\//i)?.[1] ||
    html.match(/data-yotpo-app-key=["']([A-Za-z0-9]{20,48})["']/i)?.[1];
  if (yotpoKey) reviewWidgetConfig.yotpoAppKey = yotpoKey;

  const okendoSub =
    html.match(/subscriberId["']?\s*[:=]\s*["']([0-9a-f-]{32,40})["']/i)?.[1] ||
    html.match(/oke-reviews-subscriber-id=["']([0-9a-f-]{32,40})["']/i)?.[1] ||
    html.match(/api\.okendo\.io\/v1\/stores\/([0-9a-f-]{32,40})/i)?.[1];
  if (okendoSub) reviewWidgetConfig.okendoSubscriberId = okendoSub;

  const stampedHash =
    html.match(/data-store-hash=["']([a-z0-9]{5,20})["']/i)?.[1] ||
    html.match(/storeHash["']?\s*[:=]\s*["']([a-z0-9]{5,20})["']/i)?.[1];
  if (stampedHash) reviewWidgetConfig.stampedStoreHash = stampedHash;

  const judgemeDom =
    html.match(/data-shop-domain=["']([a-z0-9.-]+\.myshopify\.com)["']/i)?.[1] ||
    myshopifyDomain;
  if (judgemeDom && reviewPlatform === 'JUDGEME') reviewWidgetConfig.judgemeShopDomain = judgemeDom;

  const contactPaths = new Set<string>();
  const aboutPaths = new Set<string>();
  let sourcingPath = '';
  for (const m of html.matchAll(/href=["'](\/[a-z0-9/_-]{2,70})["']/gi)) {
    const rawPath = m[1].split('?')[0].split('#')[0].replace(/\/+$/, '');
    if (!rawPath || rawPath === '/' || /\.(?:js|css|png|jpg|svg|pdf|xml|json)$/i.test(rawPath)) continue;
    if (/\/(?:wholesale|stockists?|b2b|retailers?|partners?(?:hips)?|contact(?:-us)?)\b/i.test(rawPath)) {
      contactPaths.add(rawPath);
    }
    if (/\/(?:suppliers?|procurement|sourcing|rfqs?|tenders?)\b/i.test(rawPath)) {
      sourcingPath ||= rawPath;
    } else if (/\/(?:about(?:-us)?|our-story|story|faq|faqs|sustainability|manufacturing|mission|impact)\b/i.test(rawPath)) {
      aboutPaths.add(rawPath);
    }
  }

  return {
    title: htmlToText(titleRaw).slice(0, 200),
    siteName: htmlToText(ogSite).slice(0, 120),
    description: htmlToText(desc).slice(0, 400),
    emails: [...emails],
    linkedinCompanyUrls: [...linkedinCompanyUrls],
    linkedinPersonUrls: [...linkedinPersonUrls],
    myshopifyDomain,
    jsonLdObjects,
    reviewPlatform,
    reviewWidgetConfig,
    discoveredSubpaths: {
      contactPaths: [...contactPaths].slice(0, 6),
      aboutPaths: [sourcingPath, ...aboutPaths].filter(Boolean).slice(0, 8),
    },
  };
}
