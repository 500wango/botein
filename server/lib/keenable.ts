import { getConfig } from '../config.ts';
import { Semaphore } from './concurrency.ts';
import type { SearxngHit } from './ssrf.ts';

// Keenable default org/IP limit is 10 RPS; keep bounded to 6 concurrent calls for headroom
const keenableSem = new Semaphore(6);

let authRateLimitedUntil = 0;
let publicRateLimitedUntil = 0;
let totalKeenableRequests = 0;
let totalKeenableHits = 0;
let totalKeenableErrors = 0;

/** Pure parser converting Keenable `/v1/search` JSON response into Botein `SearxngHit[]`. */
export function parseKeenableSearchResponse(payload: unknown, limit = 15): SearxngHit[] {
  if (!payload || typeof payload !== 'object') return [];
  const rawResults = (payload as { results?: Array<Record<string, unknown>> }).results;
  if (!Array.isArray(rawResults)) return [];

  const out: SearxngHit[] = [];
  const seen = new Set<string>();

  for (const item of rawResults) {
    if (!item || typeof item !== 'object') continue;
    const url = String(item.url || '').trim();
    if (!url || !/^https?:\/\//i.test(url)) continue;
    const normUrl = url.toLowerCase();
    if (seen.has(normUrl)) continue;
    seen.add(normUrl);

    const title = String(item.title || '').replace(/\s+/g, ' ').trim();
    const rawSnippet = String(item.snippet || item.content || item.description || '');
    // Collapse markdown headings/newlines so downstream regexes & snippets stay compact and scannable
    const content = rawSnippet
      .replace(/^#{1,6}\s+/gm, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 900);

    out.push({ title, url, content });
    if (out.length >= limit) break;
  }

  return out;
}

/**
 * Keyless `/v1/search/public` explicitly returns HTTP 429 (`public_domain_requires_api_key`) for
 * queries targeting linkedin.com; skip proactively when no API key is configured.
 */
export function shouldSkipKeylessKeenableQuery(query: string): boolean {
  return /\bsite:[^\s]*linkedin\.com\b|\blinkedin\.com\/(?:in|company)\b/i.test(String(query || ''));
}

export function getKeenableStatus(): {
  enabled: boolean;
  mode: 'API_KEY' | 'PUBLIC_KEYLESS' | 'DISABLED';
  baseUrl: string;
  requests: number;
  hits: number;
  errors: number;
  cooldownActive: boolean;
} {
  const cfg = getConfig();
  const enabled = cfg.keenableEnabled;
  const hasKey = Boolean(cfg.keenableApiKey);
  const mode = !enabled ? 'DISABLED' : hasKey ? 'API_KEY' : 'PUBLIC_KEYLESS';
  const now = Date.now();
  const cooldownActive = hasKey ? now < authRateLimitedUntil : now < publicRateLimitedUntil;
  return {
    enabled,
    mode,
    baseUrl: cfg.keenableBaseUrl,
    requests: totalKeenableRequests,
    hits: totalKeenableHits,
    errors: totalKeenableErrors,
    cooldownActive,
  };
}

/**
 * Query Keenable Web Search API (`POST /v1/search` with free 100k/mo API key, or keyless `/v1/search/public`).
 * Returns `[]` gracefully on rate-limit/network errors so callers can cleanly fall back to SearXNG or AIsa SERP.
 */
export async function searchKeenable(
  query: string,
  limit = 10,
  options: { apiKey?: string; timeoutMs?: number } = {},
): Promise<{ ok: boolean; hits: SearxngHit[]; skippedReason?: string }> {
  const cfg = getConfig();
  if (!cfg.keenableEnabled) {
    return { ok: false, hits: [], skippedReason: 'DISABLED' };
  }

  const cleanQuery = String(query || '').trim();
  if (!cleanQuery) return { ok: false, hits: [], skippedReason: 'EMPTY_QUERY' };

  const apiKey = (options.apiKey || cfg.keenableApiKey || '').trim();
  const isAuth = Boolean(apiKey);
  const now = Date.now();

  if (!isAuth && shouldSkipKeylessKeenableQuery(cleanQuery)) {
    return { ok: false, hits: [], skippedReason: 'KEYLESS_DOMAIN_RESTRICTED' };
  }
  if (isAuth && now < authRateLimitedUntil) {
    return { ok: false, hits: [], skippedReason: 'AUTH_RATE_LIMITED' };
  }
  if (!isAuth && now < publicRateLimitedUntil) {
    return { ok: false, hits: [], skippedReason: 'PUBLIC_RATE_LIMITED' };
  }

  const clampedLimit = Math.max(1, Math.min(20, Math.round(limit)));
  const endpoint = `${cfg.keenableBaseUrl}${isAuth ? '/v1/search' : '/v1/search/public'}`;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'X-Keenable-Title': 'Botein',
  };
  if (isAuth) {
    headers['X-API-Key'] = apiKey;
  }

  return keenableSem.run(async () => {
    totalKeenableRequests++;
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          query: cleanQuery,
          max_results: clampedLimit,
        }),
        signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
      });

      if (res.status === 429 || res.status === 402) {
        const bodyText = await res.text().catch(() => '');
        // Domain-specific keyless restriction does NOT mean the IP quota is exhausted
        if (!isAuth && bodyText.includes('public_domain_requires_api_key')) {
          return { ok: false, hits: [], skippedReason: 'KEYLESS_DOMAIN_RESTRICTED' };
        }
        const retryAfterSec = Number(res.headers.get('retry-after') || '0');
        const cooldownMs =
          Number.isFinite(retryAfterSec) && retryAfterSec > 0
            ? Math.min(300_000, retryAfterSec * 1000)
            : res.status === 402
              ? 15 * 60_000
              : 60_000;
        if (isAuth) authRateLimitedUntil = Date.now() + cooldownMs;
        else publicRateLimitedUntil = Date.now() + cooldownMs;
        totalKeenableErrors++;
        return { ok: false, hits: [], skippedReason: `HTTP_${res.status}` };
      }

      if (!res.ok) {
        totalKeenableErrors++;
        return { ok: false, hits: [], skippedReason: `HTTP_${res.status}` };
      }

      const data = (await res.json()) as unknown;
      const hits = parseKeenableSearchResponse(data, clampedLimit);
      totalKeenableHits += hits.length;
      return { ok: true, hits };
    } catch {
      totalKeenableErrors++;
      return { ok: false, hits: [], skippedReason: 'NETWORK_ERROR' };
    }
  });
}
