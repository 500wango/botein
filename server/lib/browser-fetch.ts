import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Browser } from 'playwright-core';
import { getConfig } from '../config.ts';
import { htmlToText, resolveSafeRecords, validatePublicUrl } from './ssrf.ts';

export interface BrowserRenderOptions {
  timeoutMs?: number;
  waitForSelector?: string;
  waitUntil?: 'domcontentloaded' | 'load' | 'networkidle';
  blockHeavyAssets?: boolean;
  scrollSteps?: number;
  settleMs?: number;
  bypassCache?: boolean;
}

export interface BrowserRenderResult {
  status: number;
  finalUrl: string;
  title: string;
  html: string;
  text: string;
  fromCache?: boolean;
}

export interface BrowserRuntimeStatus {
  enabled: boolean;
  mode: 'CDP' | 'LOCAL_CLOAK' | 'TEST_MOCK' | 'DISABLED';
  activeBrowser: boolean;
  cooldownUntil: number;
  renderCount: number;
  cacheHits: number;
  failureCount: number;
}

type TestRendererFn = (url: string, opts: BrowserRenderOptions) => Promise<BrowserRenderResult | null>;

const MAX_CACHE_ENTRIES = 100;
const CACHE_TTL_MS = 15 * 60_000;
const HOST_DNS_TTL_MS = 5 * 60_000;
const COOLDOWN_MS = 2 * 60_000;
const MAX_HTML_CHARS = 1_500_000;
const MAX_TEXT_CHARS = 250_000;

const renderCache = new Map<string, { ts: number; result: BrowserRenderResult }>();
const safeHostCache = new Map<string, { ts: number; ok: boolean }>();

let browserQueue: Promise<unknown> = Promise.resolve();
let activeBrowser: Browser | null = null;
let activeBrowserMode: 'CDP' | 'LOCAL_CLOAK' | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let consecutiveFailures = 0;
let cooldownUntil = 0;
let renderCount = 0;
let cacheHits = 0;
let failureCount = 0;
let testRendererOverride: TestRendererFn | null = null;

function hasLocalCloakLicenseFile(): boolean {
  try {
    return existsSync(path.join(os.homedir(), '.cloakbrowser', 'license.key'));
  } catch {
    return false;
  }
}

export function getBrowserRuntimeStatus(): BrowserRuntimeStatus {
  if (testRendererOverride) {
    return {
      enabled: true,
      mode: 'TEST_MOCK',
      activeBrowser: false,
      cooldownUntil,
      renderCount,
      cacheHits,
      failureCount,
    };
  }
  const cfg = getConfig();
  let mode: BrowserRuntimeStatus['mode'] = 'DISABLED';
  if (cfg.browserRenderMode !== 'false') {
    if (cfg.browserCdpUrl) {
      mode = 'CDP';
    } else if (
      cfg.browserRenderMode === 'true' ||
      Boolean(cfg.cloakBrowserLicenseKey) ||
      Boolean(process.env.CLOAKBROWSER_BINARY_PATH) ||
      hasLocalCloakLicenseFile()
    ) {
      mode = 'LOCAL_CLOAK';
    }
  }
  return {
    enabled: mode !== 'DISABLED',
    mode,
    activeBrowser: Boolean(activeBrowser && activeBrowser.isConnected()),
    cooldownUntil,
    renderCount,
    cacheHits,
    failureCount,
  };
}

export function isBrowserFetchEnabled(): boolean {
  return getBrowserRuntimeStatus().enabled;
}

export function setBrowserRendererForTest(fn: TestRendererFn | null): void {
  testRendererOverride = fn;
  consecutiveFailures = 0;
  cooldownUntil = 0;
}

export function clearBrowserRenderCache(): void {
  renderCache.clear();
  safeHostCache.clear();
}

/**
 * Pure detector identifying WAF challenges (Cloudflare / Akamai / 403 / 503) or empty CSR/SPA shells
 * where L1 HTTP `safePublicFetch` returned unusable markup and L2 browser rendering should kick in.
 */
export function detectBlockedOrThinHtml(status: number, html: string): {
  shouldFallback: boolean;
  reason: 'HTTP_BLOCKED' | 'WAF_CHALLENGE' | 'THIN_SPA_SHELL' | 'OK';
} {
  if (status === 403 || status === 429 || status === 503 || status === 520 || status === 521 || status === 522 || status === 0) {
    return { shouldFallback: true, reason: 'HTTP_BLOCKED' };
  }
  const sample = String(html || '').slice(0, 25_000);
  if (
    /<title[^>]*>\s*(?:just a moment|attention required|access denied|security check|one more step|please wait)/i.test(sample) ||
    /cf-browser-verification|challenge-platform|cdn-cgi\/challenge-platform|_cf_chl_opt|datadome|perimeterx|akamai.*access denied/i.test(sample)
  ) {
    return { shouldFallback: true, reason: 'WAF_CHALLENGE' };
  }
  const plainText = htmlToText(html);
  const looksLikeSpa =
    /<div[^>]+id=["'](?:root|app|__next|__nuxt)["']/i.test(sample) ||
    /<script[^>]+(?:type=["']module["']|__NEXT_DATA__|shopify-section|vite)/i.test(sample);
  if (plainText.length < 280 && (looksLikeSpa || html.length > 1200)) {
    return { shouldFallback: true, reason: 'THIN_SPA_SHELL' };
  }
  return { shouldFallback: false, reason: 'OK' };
}

async function isHostSafeCached(hostname: string): Promise<boolean> {
  const key = hostname.toLowerCase();
  const cached = safeHostCache.get(key);
  if (cached && Date.now() - cached.ts < HOST_DNS_TTL_MS) {
    return cached.ok;
  }
  try {
    await resolveSafeRecords(key);
    safeHostCache.set(key, { ts: Date.now(), ok: true });
    return true;
  } catch {
    safeHostCache.set(key, { ts: Date.now(), ok: false });
    return false;
  }
}

function setRenderCache(key: string, result: BrowserRenderResult): void {
  const now = Date.now();
  if (renderCache.size >= MAX_CACHE_ENTRIES) {
    for (const [k, v] of renderCache) {
      if (now - v.ts >= CACHE_TTL_MS || renderCache.size >= MAX_CACHE_ENTRIES) {
        renderCache.delete(k);
        if (renderCache.size < Math.floor(MAX_CACHE_ENTRIES * 0.8)) break;
      }
    }
  }
  renderCache.set(key, { ts: now, result });
}

function scheduleIdleShutdown(): void {
  if (idleTimer) clearTimeout(idleTimer);
  const ttl = getConfig().browserIdleTtlMs;
  idleTimer = setTimeout(() => {
    void closeBrowserFetcher();
  }, ttl);
  idleTimer.unref?.();
}

async function getOrLaunchBrowser(): Promise<Browser> {
  if (activeBrowser && activeBrowser.isConnected()) {
    scheduleIdleShutdown();
    return activeBrowser;
  }
  activeBrowser = null;
  activeBrowserMode = null;

  const cfg = getConfig();
  if (cfg.browserCdpUrl) {
    const { chromium } = await import('playwright-core');
    const browser = await chromium.connectOverCDP(cfg.browserCdpUrl, { timeout: 15_000 });
    activeBrowser = browser;
    activeBrowserMode = 'CDP';
    browser.on('disconnected', () => {
      if (activeBrowser === browser) {
        activeBrowser = null;
        activeBrowserMode = null;
      }
    });
    scheduleIdleShutdown();
    return browser;
  }

  const { launch } = await import('cloakbrowser');
  const browser = await launch({
    headless: cfg.browserHeadless,
    licenseKey: cfg.cloakBrowserLicenseKey || undefined,
    proxy: cfg.browserProxyUrl || undefined,
    humanize: true,
    locale: 'en-US',
    timezone: 'America/New_York',
  });
  activeBrowser = browser;
  activeBrowserMode = 'LOCAL_CLOAK';
  browser.on('disconnected', () => {
    if (activeBrowser === browser) {
      activeBrowser = null;
      activeBrowserMode = null;
    }
  });
  scheduleIdleShutdown();
  return browser;
}

export async function closeBrowserFetcher(): Promise<void> {
  if (idleTimer) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
  const browser = activeBrowser;
  activeBrowser = null;
  activeBrowserMode = null;
  if (browser) {
    try {
      await browser.close();
    } catch {
      // ignore disconnect errors during shutdown
    }
  }
}

async function executeBrowserRender(validatedUrl: URL, opts: BrowserRenderOptions): Promise<BrowserRenderResult | null> {
  if (testRendererOverride) {
    const mocked = await testRendererOverride(validatedUrl.href, opts);
    if (mocked) renderCount++;
    return mocked;
  }

  const cfg = getConfig();
  const timeoutMs = Math.max(5_000, Math.min(45_000, opts.timeoutMs ?? cfg.browserTimeoutMs));
  const blockHeavyAssets = opts.blockHeavyAssets !== false;

  const browser = await getOrLaunchBrowser();
  const context = await browser.newContext({
    viewport: { width: 1366, height: 900 },
    ignoreHTTPSErrors: false,
  });

  try {
    const page = await context.newPage();
    page.setDefaultTimeout(timeoutMs);
    page.setDefaultNavigationTimeout(timeoutMs);

    await page.route('**/*', async (route) => {
      const req = route.request();
      const reqUrl = req.url();
      const resourceType = req.resourceType();

      if (blockHeavyAssets && (resourceType === 'image' || resourceType === 'media' || resourceType === 'font')) {
        await route.abort();
        return;
      }

      if (reqUrl.startsWith('data:') || reqUrl.startsWith('blob:')) {
        if (req.isNavigationRequest()) {
          await route.abort('blockedbyclient');
          return;
        }
        await route.continue();
        return;
      }

      try {
        const parsed = validatePublicUrl(reqUrl);
        const safe = await isHostSafeCached(parsed.hostname);
        if (!safe) {
          await route.abort('blockedbyclient');
          return;
        }
        await route.continue();
      } catch {
        await route.abort('blockedbyclient');
      }
    });

    const response = await page.goto(validatedUrl.href, {
      waitUntil: opts.waitUntil || 'domcontentloaded',
      timeout: timeoutMs,
    });

    if (opts.waitForSelector) {
      await page.waitForSelector(opts.waitForSelector, { timeout: Math.min(8_000, Math.floor(timeoutMs * 0.5)) }).catch(() => null);
    }

    const settleMs = opts.settleMs ?? 900;
    if (settleMs > 0) {
      await page.waitForTimeout(Math.min(settleMs, 6_000));
    }

    const scrollSteps = Math.max(0, Math.min(4, opts.scrollSteps ?? 0));
    for (let i = 0; i < scrollSteps; i++) {
      await page.evaluate(() => window.scrollBy(0, Math.floor(window.innerHeight * 0.85))).catch(() => null);
      await page.waitForTimeout(450);
    }

    const finalUrlRaw = page.url();
    const validatedFinal = validatePublicUrl(finalUrlRaw);
    const html = (await page.content()).slice(0, MAX_HTML_CHARS);
    const title = (await page.title().catch(() => '')).trim();
    const rawText = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
    const text = (rawText && rawText.trim().length > 0 ? rawText : htmlToText(html)).slice(0, MAX_TEXT_CHARS);

    renderCount++;
    consecutiveFailures = 0;
    scheduleIdleShutdown();

    return {
      status: response?.status() ?? 200,
      finalUrl: validatedFinal.href,
      title,
      html,
      text,
    };
  } finally {
    await context.close().catch(() => null);
  }
}

/**
 * SSRF-guarded, single-concurrency stealth browser render with TTL caching & circuit breaker.
 * Always returns `null` cleanly when disabled, cooling down, or if rendering fails, so callers
 * can fall back to L1 HTTP / SearXNG without failing the pipeline.
 */
export async function safeBrowserRender(
  inputUrl: string,
  opts: BrowserRenderOptions = {},
): Promise<BrowserRenderResult | null> {
  if (!isBrowserFetchEnabled()) return null;
  if (!testRendererOverride && Date.now() < cooldownUntil) return null;

  // Enforce SSRF validation before touching the queue or browser (even in mock mode)
  let validated: URL;
  try {
    validated = validatePublicUrl(inputUrl);
  } catch {
    return null;
  }

  if (!testRendererOverride) {
    const safeHost = await isHostSafeCached(validated.hostname);
    if (!safeHost) return null;
  }

  const cacheKey = `${validated.href}::${opts.waitForSelector || ''}::${opts.scrollSteps || 0}`;
  if (!opts.bypassCache) {
    const cached = renderCache.get(cacheKey);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      cacheHits++;
      return { ...cached.result, fromCache: true };
    }
  }

  // Strictly serialize browser renders (1 concurrent session — fits CloakBrowser free key & avoids OOM)
  const task = browserQueue.then(async () => {
    if (!testRendererOverride && Date.now() < cooldownUntil) return null;
    try {
      const result = await executeBrowserRender(validated, opts);
      if (result) {
        setRenderCache(cacheKey, result);
      }
      return result;
    } catch (err) {
      failureCount++;
      const msg = err instanceof Error ? err.message : String(err);
      const isPageTimeout = /page\.goto:\s*Timeout|Timeout \d+ms exceeded/i.test(msg);
      const isLicenseOrMissingBinary =
        /\b(?:license\s*key|invalid\s+license|cloakbrowser\s+license|session\s+limit|concurrent\s+session|executable\s+doesn'?t\s+exist|ENOENT|ECONNREFUSED)\b/i.test(
          msg,
        );
      if (!isPageTimeout) {
        consecutiveFailures++;
      }
      if (isLicenseOrMissingBinary || consecutiveFailures >= 3) {
        cooldownUntil = Date.now() + COOLDOWN_MS;
        console.warn(`[browser-fetch] Entering 120s cooldown (${activeBrowserMode || 'LOCAL_CLOAK'}): ${msg}`);
      }
      return null;
    }
  });

  browserQueue = task.catch(() => null);
  return task;
}
