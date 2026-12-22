import type pg from 'pg';
import { getConfig, unsealSecret } from '../config.ts';
import { canSpendBudget, reconcileReservedBudget, reserveBudget } from '../connectors/dataforseo.ts';
import { Semaphore, TtlLruCache } from './concurrency.ts';

const AISA_MCP_URL = 'https://mcp.aisa.one/mcp';

export interface AisaAccountStatus {
  configured: boolean;
  ok: boolean;
  keyPrefix: string;
  availableUsd: number;
  usedTodayUsd: number;
  used30dUsd: number;
  lowBalance: boolean;
  error?: string;
}

export interface AisaToolCallResult<T = unknown> {
  ok: boolean;
  data: T | null;
  chargedUsd: number;
  estimatedUsd: number;
  reason?: 'NO_KEY' | 'INSUFFICIENT_BALANCE' | 'BUDGET_LIMIT' | 'QUOTE_FAILED' | 'EXEC_FAILED' | 'NETWORK_ERROR';
  error?: string;
  fromCache?: boolean;
}

// Per-key circuit breakers & bounded TTL-LRU caches so paid AIsa tools never double-bill or leak across tenants
const aisaInsufficientByKey = new Map<string, number>();
const aisaKeyCache = new TtlLruCache<string, string>(64, 60_000);
const aisaToolCache = new TtlLruCache<string, AisaToolCallResult<unknown>>(1000, 20 * 60_000);
const inflightAisaCalls = new Map<string, Promise<AisaToolCallResult<unknown>>>();
const aisaConcurrencySem = new Semaphore(6);
let cachedAccountStatus: { keyHash: string; fetchedAt: number; status: AisaAccountStatus } | null = null;

function keyScope(apiKey?: string): string {
  const clean = String(apiKey || '').trim();
  return clean ? clean.slice(0, 16) : '__default__';
}

export function resetAisaGatewayStateForTests(): void {
  aisaInsufficientByKey.clear();
  aisaKeyCache.clear();
  aisaToolCache.clear();
  inflightAisaCalls.clear();
  cachedAccountStatus = null;
}

export function isAisaInBalanceCooldown(apiKey?: string): boolean {
  const now = Date.now();
  if (apiKey) {
    return now < (aisaInsufficientByKey.get(keyScope(apiKey)) || 0);
  }
  // Backwards-compatible check when no key passed
  for (const until of aisaInsufficientByKey.values()) {
    if (now < until) return true;
  }
  return false;
}

function markAisaInsufficientBalance(cooldownMs = 5 * 60_000, apiKey?: string): void {
  aisaInsufficientByKey.set(keyScope(apiKey), Date.now() + cooldownMs);
}

/**
 * Resolve AIsa API key from DB (`DATAFORSEO_AMAZON` saved credentials when Bearer `sk-aisa-...`) or `.env` `AISA_API_KEY`.
 */
export async function getAisaApiKey(pool: pg.Pool, workspaceId: string): Promise<string> {
  const cached = aisaKeyCache.get(workspaceId);
  if (cached !== undefined) return cached;

  const cfg = getConfig();
  let resolved = cfg.aisaApiKey;
  try {
    const row = (
      await pool.query<{ credentials_enc: string }>(
        "SELECT credentials_enc FROM source_connectors WHERE workspace_id = $1 AND connector_type = 'DATAFORSEO_AMAZON' LIMIT 1",
        [workspaceId],
      )
    ).rows[0];
    if (row?.credentials_enc) {
      const parsed = JSON.parse(unsealSecret(row.credentials_enc)) as Record<string, string>;
      const saved = (parsed.aisa_api_key || parsed.aisaApiKey || parsed.api_key || parsed.apiKey || '').trim();
      if (saved && (/^sk-aisa/i.test(saved) || !parsed.login)) resolved = saved;
    }
  } catch {
    // ignore malformed DB credentials
  }
  aisaKeyCache.set(workspaceId, resolved);
  return resolved;
}

async function rawMcpToolCall(
  apiKey: string,
  toolName: string,
  args: Record<string, unknown>,
  timeoutMs = 25_000,
): Promise<{ status: number; text: string; json: unknown }> {
  const res = await fetch(AISA_MCP_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: Date.now(),
      method: 'tools/call',
      params: {
        name: toolName,
        arguments: args,
      },
    }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const rawText = await res.text().catch(() => '');
  let body: {
    error?: { message?: string; code?: number };
    result?: { content?: Array<{ text?: string }>; isError?: boolean };
  } = {};
  if (rawText) {
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('text/event-stream') || rawText.trimStart().startsWith('data:')) {
      // Parse last JSON data frame from SSE response
      const dataLines = rawText
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).trim())
        .filter((l) => l && l !== '[DONE]');
      for (let i = dataLines.length - 1; i >= 0; i--) {
        try {
          body = JSON.parse(dataLines[i]);
          break;
        } catch {
          // try earlier frame
        }
      }
    } else {
      try {
        body = JSON.parse(rawText);
      } catch {
        body = {};
      }
    }
  }
  const text = body?.result?.content?.map((c) => c.text || '').join('\n') || '';
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
  } else {
    parsed = body;
  }
  return { status: res.status, text, json: parsed };
}

/**
 * Free read-only AIsa wallet & usage check (cached for 60s).
 */
export async function getAisaAccountStatus(apiKey: string, forceRefresh = false): Promise<AisaAccountStatus> {
  const cleanKey = apiKey.trim();
  if (!cleanKey) {
    return {
      configured: false,
      ok: false,
      keyPrefix: '',
      availableUsd: 0,
      usedTodayUsd: 0,
      used30dUsd: 0,
      lowBalance: false,
      error: '未配置 AISA_API_KEY',
    };
  }

  const keyTag = cleanKey.slice(0, 12);
  if (!forceRefresh && cachedAccountStatus && cachedAccountStatus.keyHash === keyTag && Date.now() - cachedAccountStatus.fetchedAt < 60_000) {
    return cachedAccountStatus.status;
  }

  try {
    const resp = await rawMcpToolCall(cleanKey, 'account', {}, 15_000);
    const data = resp.json as {
      ok?: boolean;
      key?: { prefix?: string };
      balance?: { available_usd?: number; account_usd?: number };
      usage?: { today?: { charged_usd?: number }; last_30d?: { charged_usd?: number } };
      errors?: Array<{ message?: string }>;
    };

    const availableUsd = Number(data?.balance?.available_usd ?? data?.balance?.account_usd ?? 0);
    const status: AisaAccountStatus = {
      configured: true,
      ok: Boolean(data?.ok),
      keyPrefix: data?.key?.prefix || `${cleanKey.slice(0, 10)}…`,
      availableUsd: Number.isFinite(availableUsd) ? availableUsd : 0,
      usedTodayUsd: Number(data?.usage?.today?.charged_usd || 0),
      used30dUsd: Number(data?.usage?.last_30d?.charged_usd || 0),
      lowBalance: Number.isFinite(availableUsd) && availableUsd < 0.5,
      ...(data?.errors?.length ? { error: data.errors[0]?.message || '账户查询异常' } : {}),
    };
    if (status.ok && status.availableUsd < 0.005) {
      markAisaInsufficientBalance(2 * 60_000, cleanKey);
    } else if (status.ok && status.availableUsd >= 0.02) {
      aisaInsufficientByKey.delete(keyScope(cleanKey));
    }
    cachedAccountStatus = { keyHash: keyTag, fetchedAt: Date.now(), status };
    return status;
  } catch (err) {
    return {
      configured: true,
      ok: false,
      keyPrefix: `${cleanKey.slice(0, 10)}…`,
      availableUsd: 0,
      usedTodayUsd: 0,
      used30dUsd: 0,
      lowBalance: false,
      error: err instanceof Error ? err.message : '无法连接 AIsa 网关',
    };
  }
}

/**
 * Execute a published AIsa tool following the official `batch_quote` -> `batch_use` protocol,
 * enforcing workspace budget ceilings and immediately tripping the balance cooldown on 402.
 */
export async function executeAisaTool<T = Record<string, unknown>>(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  connectorTypeForBudget: string,
  toolName: string,
  args: Record<string, unknown>,
  options: { maxCostUsd: number; timeoutMs?: number; bypassCache?: boolean } = { maxCostUsd: 0.05 },
): Promise<AisaToolCallResult<T>> {
  const cleanKey = apiKey.trim();
  if (!cleanKey) {
    return { ok: false, data: null, chargedUsd: 0, estimatedUsd: 0, reason: 'NO_KEY' };
  }
  if (isAisaInBalanceCooldown(cleanKey)) {
    return { ok: false, data: null, chargedUsd: 0, estimatedUsd: 0, reason: 'INSUFFICIENT_BALANCE' };
  }

  // Deduplicate & cache identical tool calls (positive & negative results) so repeated syncs never double-bill
  const reqCacheKey = `${workspaceId}::${toolName}::${JSON.stringify(args)}`;
  if (!options.bypassCache) {
    const cached = aisaToolCache.get(reqCacheKey);
    if (cached) return { ...(cached as AisaToolCallResult<T>), chargedUsd: 0, fromCache: true };
    const inflight = inflightAisaCalls.get(reqCacheKey);
    if (inflight) return inflight as Promise<AisaToolCallResult<T>>;
  }

  // Only short-circuit if we ALREADY have a fresh cached balance showing empty wallet (never block on extra /account RTT)
  const keyTag = cleanKey.slice(0, 12);
  if (
    cachedAccountStatus &&
    cachedAccountStatus.keyHash === keyTag &&
    Date.now() - cachedAccountStatus.fetchedAt < 60_000 &&
    cachedAccountStatus.status.ok &&
    cachedAccountStatus.status.availableUsd < 0.002
  ) {
    markAisaInsufficientBalance(3 * 60_000, cleanKey);
    return { ok: false, data: null, chargedUsd: 0, estimatedUsd: 0, reason: 'INSUFFICIENT_BALANCE', error: 'AIsa 账户余额不足' };
  }

  const maxReserve = Math.max(0.001, options.maxCostUsd);
  if (!(await canSpendBudget(pool, workspaceId, maxReserve))) {
    return { ok: false, data: null, chargedUsd: 0, estimatedUsd: 0, reason: 'BUDGET_LIMIT' };
  }

  const runExec = (): Promise<AisaToolCallResult<T>> =>
    aisaConcurrencySem.run(async () => {
      const callId = `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

      // 1. Free batch_quote to validate schema, obtain session_id, and check exact max price
      let sessionId: string | undefined;
      let estimatedUsd = maxReserve;
      try {
        const quoteResp = await rawMcpToolCall(
          cleanKey,
          'batch_quote',
          {
            calls: [{ call_id: callId, tool: toolName, arguments: args }],
          },
          12_000,
        );
        const quoteJson = quoteResp.json as {
          session_id?: string;
          error_count?: number;
          auto_execute_eligible?: boolean;
          results?: Array<{
            call_id?: string;
            ok?: boolean;
            error?: { message?: string; code?: string };
            data?: { estimated_cost_micros_usd?: number; max_cost_micros_usd?: number };
          }>;
        };
        if (
          quoteResp.status === 402 ||
          /insufficient\s*(?:balance|funds|credit)|payment\s*required|balance\s*too\s*low/i.test(
            String(quoteJson?.results?.[0]?.error?.message || ''),
          )
        ) {
          markAisaInsufficientBalance(5 * 60_000, cleanKey);
          return { ok: false, data: null, chargedUsd: 0, estimatedUsd: 0, reason: 'INSUFFICIENT_BALANCE' };
        }
        const firstQuote = quoteJson?.results?.[0];
        if (!firstQuote || (quoteJson.error_count && quoteJson.error_count > 0) || firstQuote.error) {
          return {
            ok: false,
            data: null,
            chargedUsd: 0,
            estimatedUsd: 0,
            reason: 'QUOTE_FAILED',
            error: firstQuote?.error?.message || 'AIsa 报价失败',
          };
        }
        sessionId = quoteJson.session_id;
        const estMicros = Number(firstQuote.data?.max_cost_micros_usd ?? firstQuote.data?.estimated_cost_micros_usd ?? 0);
        if (estMicros > 0) {
          estimatedUsd = estMicros / 1_000_000;
        }
        if (estimatedUsd > maxReserve * 1.15) {
          return {
            ok: false,
            data: null,
            chargedUsd: 0,
            estimatedUsd,
            reason: 'BUDGET_LIMIT',
            error: `AIsa 单次报价 $${estimatedUsd.toFixed(4)} 超过上限 $${maxReserve.toFixed(4)}`,
          };
        }
      } catch (err) {
        return {
          ok: false,
          data: null,
          chargedUsd: 0,
          estimatedUsd: 0,
          reason: 'NETWORK_ERROR',
          error: err instanceof Error ? err.message : String(err),
        };
      }

      // Reserve workspace budget before executing billable call
      const reserved = await reserveBudget(pool, workspaceId, connectorTypeForBudget, estimatedUsd);
      if (!reserved) {
        return { ok: false, data: null, chargedUsd: 0, estimatedUsd, reason: 'BUDGET_LIMIT' };
      }

      // 2. Execute via batch_use
      try {
        const execResp = await rawMcpToolCall(
          cleanKey,
          'batch_use',
          {
            ...(sessionId ? { session_id: sessionId } : {}),
            calls: [{ call_id: callId, tool: toolName, arguments: args }],
          },
          options.timeoutMs ?? 28_000,
        );

        if (execResp.status === 402) {
          await reconcileReservedBudget(pool, workspaceId, connectorTypeForBudget, estimatedUsd, 0);
          markAisaInsufficientBalance(5 * 60_000, cleanKey);
          cachedAccountStatus = null;
          return { ok: false, data: null, chargedUsd: 0, estimatedUsd, reason: 'INSUFFICIENT_BALANCE' };
        }

        const execJson = execResp.json as {
          error_count?: number;
          total_charged_micros_usd?: number;
          total_customer_cost_micros_usd?: number;
          results?: Array<{
            call_id?: string;
            ok?: boolean;
            successful?: boolean;
            status?: string;
            http_status?: number;
            upstream_status?: number;
            charged_micros_usd?: number;
            customer_cost_micros_usd?: number;
            charged_usd?: number;
            cost_usd?: number;
            data?: T;
            body?: T;
            result?: T;
            error?: { message?: string; code?: string; status?: number };
          }>;
        };

        const item = execJson?.results?.[0];
        const chargedMicros = Number(
          item?.customer_cost_micros_usd ??
            item?.charged_micros_usd ??
            execJson?.total_customer_cost_micros_usd ??
            execJson?.total_charged_micros_usd ??
            NaN,
        );
        let actualCharged = Number.isFinite(chargedMicros)
          ? chargedMicros / 1_000_000
          : Number.isFinite(Number(item?.charged_usd ?? item?.cost_usd))
            ? Number(item?.charged_usd ?? item?.cost_usd)
            : estimatedUsd;

        const statusCode = item?.upstream_status ?? item?.http_status;
        if (!item || item.error || item.ok === false || item.successful === false || (statusCode && statusCode >= 400)) {
          const errMsg = item?.error?.message || `HTTP ${statusCode || execResp.status}`;
          if (
            statusCode === 402 ||
            item?.error?.status === 402 ||
            /insufficient\s*(?:balance|funds|credit)|payment\s*required|balance\s*too\s*low/i.test(errMsg)
          ) {
            markAisaInsufficientBalance(5 * 60_000, cleanKey);
            cachedAccountStatus = null;
            await reconcileReservedBudget(pool, workspaceId, connectorTypeForBudget, estimatedUsd, 0);
            return { ok: false, data: null, chargedUsd: 0, estimatedUsd, reason: 'INSUFFICIENT_BALANCE', error: errMsg };
          }
          await reconcileReservedBudget(
            pool,
            workspaceId,
            connectorTypeForBudget,
            estimatedUsd,
            Number.isFinite(chargedMicros) ? actualCharged : 0,
          );
          return {
            ok: false,
            data: null,
            chargedUsd: Number.isFinite(chargedMicros) ? actualCharged : 0,
            estimatedUsd,
            reason: 'EXEC_FAILED',
            error: errMsg,
          };
        }

        const payload = (item.data ?? item.body ?? item.result ?? null) as T | null;
        if (!Number.isFinite(chargedMicros) && payload && typeof payload === 'object') {
          const st = String((payload as Record<string, unknown>).status || '').toLowerCase();
          if (st === 'not_found') actualCharged = 0;
        }

        await reconcileReservedBudget(pool, workspaceId, connectorTypeForBudget, estimatedUsd, actualCharged);
        if (actualCharged > 0 && cachedAccountStatus && cachedAccountStatus.keyHash === keyTag) {
          cachedAccountStatus.status.availableUsd = Math.max(0, cachedAccountStatus.status.availableUsd - actualCharged);
          cachedAccountStatus.status.usedTodayUsd += actualCharged;
          cachedAccountStatus.status.lowBalance = cachedAccountStatus.status.availableUsd < 0.5;
        }
        const out: AisaToolCallResult<T> = { ok: true, data: payload, chargedUsd: actualCharged, estimatedUsd };
        if (!options.bypassCache) {
          aisaToolCache.set(reqCacheKey, out, 20 * 60_000);
        }
        return out;
      } catch (err) {
        await reconcileReservedBudget(pool, workspaceId, connectorTypeForBudget, estimatedUsd, 0);
        return {
          ok: false,
          data: null,
          chargedUsd: 0,
          estimatedUsd,
          reason: 'NETWORK_ERROR',
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });

  if (options.bypassCache) return runExec();
  const p = runExec().finally(() => {
    if (inflightAisaCalls.get(reqCacheKey) === p) inflightAisaCalls.delete(reqCacheKey);
  });
  inflightAisaCalls.set(reqCacheKey, p as Promise<AisaToolCallResult<unknown>>);
  return p;
}

/* -------------------------------------------------------------------------- */
/* Pure Parsers for AIsa Unified Data Contracts (Unit-Testable)               */
/* -------------------------------------------------------------------------- */

export interface ParsedAisaWorkEmail {
  email: string;
  deliverability: 'DELIVERABLE' | 'CATCH_ALL' | 'MX_VALID';
  confidence: number;
  isCatchAll: boolean;
  note: string;
}

export function parseAisaFindWorkEmailResponse(payload: unknown): ParsedAisaWorkEmail | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as {
    status?: string;
    result?: {
      email?: string | null;
      candidates?: Array<{
        address?: string;
        type?: string | null;
        deliverability?: string | null;
        confidence?: number | null;
        is_catch_all?: boolean | null;
      }> | null;
    } | null;
  };

  if (obj.status === 'not_found') return null;
  const candidates = (obj.result?.candidates || []).filter((c) => c?.address && c.type !== 'personal');
  const best =
    candidates.find((c) => c.deliverability === 'valid' && !c.is_catch_all) ||
    candidates.find((c) => c.deliverability === 'valid') ||
    candidates.find((c) => c.deliverability === 'catch_all') ||
    candidates[0];

  const email = (best?.address || obj.result?.email || '').trim().toLowerCase();
  if (!email || !email.includes('@')) return null;

  const rawDeliv = String(best?.deliverability || '').trim().toLowerCase();
  if (rawDeliv === 'invalid' || rawDeliv === 'undeliverable' || rawDeliv === 'bounced' || rawDeliv === 'disposable') {
    return null;
  }

  const isCatchAll = Boolean(best?.is_catch_all || rawDeliv === 'catch_all' || rawDeliv === 'risky' || rawDeliv === 'accept_all');
  const isExplicitValid = rawDeliv === 'valid' || rawDeliv === 'deliverable' || rawDeliv === 'verified';
  const deliverability: 'DELIVERABLE' | 'CATCH_ALL' | 'MX_VALID' =
    isExplicitValid && !isCatchAll
      ? 'DELIVERABLE'
      : isCatchAll
        ? 'CATCH_ALL'
        : 'MX_VALID';
  const rawConf = typeof best?.confidence === 'number' ? (best.confidence <= 1 ? Math.round(best.confidence * 100) : Math.round(best.confidence)) : 0;
  const confidence = deliverability === 'DELIVERABLE' ? Math.max(88, Math.min(98, rawConf || 93)) : Math.max(60, Math.min(78, rawConf || 68));

  return {
    email,
    deliverability,
    confidence,
    isCatchAll,
    note:
      deliverability === 'DELIVERABLE'
        ? `AIsa 聚合瀑布实测可直达 (置信 ${confidence}%)`
        : `AIsa 聚合瀑布命中 Catch-All 邮箱 (置信 ${confidence}%)`,
  };
}

export interface ParsedAisaVerifyVerdict {
  status: 'DELIVERABLE' | 'CATCH_ALL' | 'INVALID' | null;
  confidence: number;
  note: string;
}

export function parseAisaVerifyEmailResponse(payload: unknown): ParsedAisaVerifyVerdict {
  if (!payload || typeof payload !== 'object') {
    return { status: null, confidence: 50, note: 'AIsa 核验无有效返回' };
  }
  const obj = payload as {
    status?: string;
    result?: {
      deliverability?: string;
      is_catch_all?: boolean | null;
      is_disposable?: boolean | null;
      is_role_account?: boolean | null;
      mx_found?: boolean | null;
    } | null;
  };
  if (obj.status === 'not_found' || !obj.result) {
    return { status: null, confidence: 50, note: 'AIsa 核验暂无法确认 (未扣费)' };
  }
  const r = obj.result;
  if (r.is_disposable || r.mx_found === false) {
    return { status: 'INVALID', confidence: 0, note: 'AIsa 核验: 一次性邮箱或无有效 MX' };
  }
  const d = String(r.deliverability || '').toLowerCase();
  if (d === 'valid') {
    return {
      status: 'DELIVERABLE',
      confidence: 94,
      note: r.is_catch_all ? 'AIsa 核验穿透 Catch-All 可直达 (94%)' : 'AIsa 聚合核验实测可直达 (94%)',
    };
  }
  if (d === 'invalid') {
    return { status: 'INVALID', confidence: 0, note: 'AIsa 聚合核验实测邮箱不存在' };
  }
  if (d === 'catch_all' || d === 'risky') {
    return {
      status: 'CATCH_ALL',
      confidence: 62,
      note: 'AIsa 聚合核验判定 Catch-All / Risky',
    };
  }
  return { status: null, confidence: 50, note: 'AIsa 核验未给明确结论' };
}

export interface AisaTradeShipmentRow {
  importerId?: string;
  consignee: string;
  shipper: string;
  shipperCountry: string;
  hsCode: string;
  productDesc: string;
  teu: number;
  weightKg: number | null;
  arrivalDate: string | null;
  sourceRef: string;
}

export function parseAisaTradeShipmentsResponse(payload: unknown): AisaTradeShipmentRow[] {
  if (!payload || typeof payload !== 'object') return [];
  const data = (payload as { data?: Array<Record<string, unknown>> }).data;
  if (!Array.isArray(data)) return [];

  const out: AisaTradeShipmentRow[] = [];
  for (const row of data) {
    const importerObj = (row.importer || row.consignee || {}) as { name?: string; country?: string; id?: string };
    const exporterObj = (row.exporter || row.shipper || {}) as { name?: string; country?: string; id?: string };
    const consignee = String(importerObj.name || row.brand || '').trim();
    const shipper = String(exporterObj.name || 'Unknown Overseas Shipper').trim();
    if (!consignee || consignee.length < 3) continue;

    const hsRaw = Array.isArray(row.hs_codes) ? String(row.hs_codes[0] || '').trim() : String(row.hs_code || '').trim();
    const desc = String(row.description_full || row.description || row.product || '').trim();
    const teuNum = Number(row.teu ?? row.container_count ?? 1);
    const weightNum = Number(row.weight_kg ?? row.gross_weight_kg ?? NaN);
    const dateStr = typeof row.date === 'string' && /^\d{4}-\d{2}-\d{2}/.test(row.date) ? row.date.slice(0, 10) : null;
    const bol = String(row.bill_of_lading || row.id || '').trim();

    out.push({
      importerId: typeof importerObj.id === 'string' && importerObj.id.trim() ? importerObj.id.trim() : undefined,
      consignee,
      shipper,
      shipperCountry: String(exporterObj.country || 'CN').slice(0, 40),
      hsCode: hsRaw.slice(0, 30),
      productDesc: desc.slice(0, 500),
      teu: Number.isFinite(teuNum) && teuNum > 0 ? teuNum : 1,
      weightKg: Number.isFinite(weightNum) && weightNum > 0 ? weightNum : null,
      arrivalDate: dateStr,
      sourceRef: bol ? `AISA_TRADE_BOL:${bol}` : 'AISA_GLOBAL_TRADE_API',
    });
  }
  return out;
}

export interface AisaTradeCompanyRow {
  id: string;
  name: string;
  country: string;
  website: string;
  shipments: number;
  sampleProduct: string;
  recordedValueUsd: number | null;
}

export function parseAisaTradeCompaniesResponse(payload: unknown): AisaTradeCompanyRow[] {
  if (!payload || typeof payload !== 'object') return [];
  const data = (payload as { data?: Array<Record<string, unknown>> }).data;
  if (!Array.isArray(data)) return [];
  const out: AisaTradeCompanyRow[] = [];
  for (const row of data) {
    const id = String(row.id || '').trim();
    const name = String(row.name || '').trim();
    if (!id || !name || name.length < 3) continue;
    const rawWeb = String(row.website || '')
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/^www\./, '')
      .replace(/\/.*$/, '');
    out.push({
      id,
      name,
      country: String(row.country || 'US').trim().toUpperCase(),
      website: rawWeb,
      shipments: Math.max(0, Number(row.shipments || 0)),
      sampleProduct: String(row.sample_product || '').trim().slice(0, 300),
      recordedValueUsd: Number.isFinite(Number(row.recorded_value_usd)) ? Number(row.recorded_value_usd) : null,
    });
  }
  return out;
}

export interface AisaTradeContactRow {
  fullName: string;
  jobTitle: string;
  department: string;
  seniority: string;
  email: string;
  deliverability: 'DELIVERABLE' | 'CATCH_ALL';
  linkedinUrl: string;
  phone: string;
}

export function parseAisaTradeContactsResponse(payload: unknown): {
  domain: string;
  contacts: AisaTradeContactRow[];
} {
  if (!payload || typeof payload !== 'object') return { domain: '', contacts: [] };
  const obj = payload as {
    data?: Array<Record<string, unknown>>;
    query?: { domain?: string | null };
  };
  const domain = String(obj.query?.domain || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/^www\./, '')
    .replace(/\/.*$/, '');

  const out: AisaTradeContactRow[] = [];
  for (const row of Array.isArray(obj.data) ? obj.data : []) {
    const email = String(row.email || '').trim().toLowerCase();
    if (!email || !email.includes('@')) continue;
    const fullName = String(row.name || '').trim();
    const title = String(row.title || row.position || '').trim();
    const department = String(row.department || '').trim().toLowerCase();
    const seniority = String(row.seniority || '').trim().toLowerCase();
    const emailStatus = String(row.email_status || '').trim().toLowerCase();
    if (emailStatus === 'invalid' || emailStatus === 'bounced' || emailStatus === 'undeliverable') continue;
    const linkedinUrl = String(row.linkedin_url || '').trim();
    const phones = Array.isArray(row.phones) ? row.phones : [];
    const firstPhone =
      typeof phones[0] === 'string'
        ? phones[0]
        : phones[0] && typeof phones[0] === 'object'
          ? String((phones[0] as { number?: string; phone?: string }).number || (phones[0] as { phone?: string }).phone || '')
          : '';

    out.push({
      fullName: fullName || email.split('@')[0],
      jobTitle: title || (department ? `${department} (${seniority || 'decision maker'})` : 'Purchasing / Operations'),
      department,
      seniority,
      email,
      deliverability:
        emailStatus === 'verified' || emailStatus === 'valid' || emailStatus === 'deliverable'
          ? 'DELIVERABLE'
          : 'CATCH_ALL',
      linkedinUrl,
      phone: firstPhone.trim(),
    });
  }
  return { domain, contacts: out };
}

/* -------------------------------------------------------------------------- */
/* High-Level AIsa Typed Connectors                                           */
/* -------------------------------------------------------------------------- */

export async function aisaFindWorkEmail(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  input: {
    fullName?: string;
    firstName?: string;
    lastName?: string;
    companyDomain?: string;
    companyName?: string;
    linkedinUrl?: string;
  },
): Promise<{ ok: boolean; parsed: ParsedAisaWorkEmail | null; reason?: AisaToolCallResult['reason'] }> {
  const payloadInput: Record<string, string> = {};
  if (input.companyDomain) payloadInput.company_domain = input.companyDomain;
  if (input.companyName) payloadInput.company_name = input.companyName;
  if (input.linkedinUrl) payloadInput.linkedin_url = input.linkedinUrl;
  if (input.fullName) payloadInput.full_name = input.fullName;
  if (input.firstName) payloadInput.first_name = input.firstName;
  if (input.lastName) payloadInput.last_name = input.lastName;

  const res = await executeAisaTool(
    pool,
    workspaceId,
    apiKey,
    'FULLENRICH_WATERFALL',
    'task_people.find_work_email',
    {
      'X-AISA-Max-Price-USD': '0.03',
      body: { input: payloadInput },
    },
    { maxCostUsd: 0.03, timeoutMs: 30_000 },
  );
  if (!res.ok) return { ok: false, parsed: null, reason: res.reason };
  return { ok: true, parsed: parseAisaFindWorkEmailResponse(res.data) };
}

export function parseAisaFullEnrichWorkEmailResponse(payload: unknown): ParsedAisaWorkEmail | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const data = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;
  const contact = (data.contact && typeof data.contact === 'object' ? data.contact : data) as Record<string, unknown>;
  const emailsArr = Array.isArray(contact.emails) ? (contact.emails as Array<Record<string, unknown>>) : [];
  const firstEntry = emailsArr[0] || {};

  const rawEmail = String(
    contact.most_probable_email ||
      firstEntry.email ||
      contact.work_email ||
      contact.email ||
      data.work_email ||
      data.email ||
      '',
  )
    .trim()
    .toLowerCase();
  if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(rawEmail)) return null;

  const rawStatus = String(
    contact.most_probable_email_status ||
      firstEntry.status ||
      contact.email_status ||
      data.status ||
      '',
  )
    .trim()
    .toUpperCase();
  if (rawStatus.includes('INVALID') || rawStatus.includes('BOUNCE') || rawStatus.includes('UNDELIVERABLE')) {
    return null;
  }
  const isCatchAll = rawStatus.includes('CATCH') || rawStatus.includes('RISKY') || rawStatus.includes('ACCEPT_ALL');
  const isExplicitValid =
    rawStatus.includes('DELIVERABLE') || rawStatus === 'VALID' || rawStatus === 'VERIFIED' || rawStatus === 'OK';
  const deliverability: 'DELIVERABLE' | 'CATCH_ALL' | 'MX_VALID' = isCatchAll
    ? 'CATCH_ALL'
    : isExplicitValid
      ? 'DELIVERABLE'
      : 'MX_VALID';
  return {
    email: rawEmail,
    deliverability,
    confidence: deliverability === 'DELIVERABLE' ? 93 : deliverability === 'CATCH_ALL' ? 72 : 68,
    isCatchAll,
    note:
      deliverability === 'DELIVERABLE'
        ? 'AIsa FullEnrich 15+源实测可直达'
        : isCatchAll
          ? 'AIsa FullEnrich 命中 (Catch-All)'
          : 'AIsa FullEnrich 命中 (待核验)',
  };
}

export async function aisaFullEnrichWorkEmail(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  input: {
    firstName?: string;
    lastName?: string;
    companyDomain?: string;
    companyName?: string;
    linkedinUrl?: string;
  },
): Promise<{ ok: boolean; parsed: ParsedAisaWorkEmail | null; reason?: AisaToolCallResult['reason'] }> {
  const hasNameAndCompany = Boolean(input.firstName && input.lastName && (input.companyDomain || input.companyName));
  if (!input.linkedinUrl && !hasNameAndCompany) {
    return { ok: false, parsed: null };
  }
  const body: Record<string, string> = {};
  if (input.linkedinUrl) body.linkedin_url = input.linkedinUrl;
  if (input.firstName) body.first_name = input.firstName;
  if (input.lastName) body.last_name = input.lastName;
  if (input.companyDomain) body.domain = input.companyDomain;
  if (input.companyName) body.company_name = input.companyName;

  const res = await executeAisaTool(
    pool,
    workspaceId,
    apiKey,
    'FULLENRICH_WATERFALL',
    'fullenrich.contacts.work-email',
    { body },
    { maxCostUsd: 0.06, timeoutMs: 35_000 },
  );
  if (!res.ok) return { ok: false, parsed: null, reason: res.reason };
  return { ok: true, parsed: parseAisaFullEnrichWorkEmailResponse(res.data) };
}

export function parseAisaFindymailResponse(payload: unknown): ParsedAisaWorkEmail | null {
  if (!payload || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const data = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;
  const contact = (data.contact && typeof data.contact === 'object' ? data.contact : data) as Record<string, unknown>;

  const rawEmail = String(contact.email || data.email || obj.email || '').trim().toLowerCase();
  if (!rawEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(rawEmail)) return null;

  const rawStatus = String(contact.status || data.status || '').trim().toLowerCase();
  if (rawStatus === 'invalid' || rawStatus === 'undeliverable' || contact.verified === false) {
    return null;
  }
  const isCatchAll = rawStatus.includes('catch') || rawStatus.includes('risky') || rawStatus.includes('accept_all');
  const isExplicitValid =
    contact.verified === true ||
    data.verified === true ||
    rawStatus === 'valid' ||
    rawStatus === 'deliverable' ||
    rawStatus === 'verified';
  const deliverability: 'DELIVERABLE' | 'CATCH_ALL' | 'MX_VALID' = isCatchAll
    ? 'CATCH_ALL'
    : isExplicitValid
      ? 'DELIVERABLE'
      : 'MX_VALID';
  return {
    email: rawEmail,
    deliverability,
    confidence: deliverability === 'DELIVERABLE' ? 93 : deliverability === 'CATCH_ALL' ? 72 : 68,
    isCatchAll,
    note:
      deliverability === 'DELIVERABLE'
        ? 'AIsa Findymail 高精度核验可直达'
        : isCatchAll
          ? 'AIsa Findymail 命中 (Catch-All)'
          : 'AIsa Findymail 命中 (待核验)',
  };
}

export async function aisaFindymailSearchName(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  input: { fullName: string; companyDomain: string },
): Promise<{ ok: boolean; parsed: ParsedAisaWorkEmail | null; reason?: AisaToolCallResult['reason'] }> {
  const name = input.fullName.trim();
  const domain = input.companyDomain.trim().toLowerCase();
  if (!name || !domain) return { ok: false, parsed: null };

  const res = await executeAisaTool(
    pool,
    workspaceId,
    apiKey,
    'PROSPEO_EMAIL_FINDER',
    'findymail.search-name',
    { body: { name, domain } },
    { maxCostUsd: 0.04, timeoutMs: 25_000 },
  );
  if (!res.ok) return { ok: false, parsed: null, reason: res.reason };
  return { ok: true, parsed: parseAisaFindymailResponse(res.data) };
}

export function parseAisaScrubbyVerifyResponse(payload: unknown): ParsedAisaVerifyVerdict {
  if (!payload || typeof payload !== 'object') {
    return { status: null, confidence: 60, note: '' };
  }
  const obj = payload as Record<string, unknown>;
  const data = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;
  const raw = String(data.status || data.result || obj.status || obj.result || '')
    .trim()
    .toLowerCase();
  if (raw === 'valid' || raw === 'deliverable' || raw === 'ok' || raw === 'safe') {
    return { status: 'DELIVERABLE', confidence: 93, note: 'AIsa Scrubby Catch-All 深度核验可直达' };
  }
  if (raw === 'invalid' || raw === 'undeliverable' || raw === 'bounced' || raw === 'bad') {
    return { status: 'INVALID', confidence: 0, note: 'AIsa Scrubby 实测邮箱失效' };
  }
  if (raw === 'catch_all' || raw === 'catch-all' || raw === 'accept_all' || raw === 'risky') {
    return { status: 'CATCH_ALL', confidence: 62, note: 'AIsa Scrubby 判定 Catch-All 风险域' };
  }
  return { status: null, confidence: 60, note: '' };
}

export async function aisaScrubbyVerifyEmail(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  email: string,
): Promise<{ ok: boolean; parsed: ParsedAisaVerifyVerdict | null; reason?: AisaToolCallResult['reason'] }> {
  const res = await executeAisaTool(
    pool,
    workspaceId,
    apiKey,
    'BOUNCEBAN_CATCHALL_VERIFIER',
    'scrubby.people-email-verify',
    { body: { email } },
    { maxCostUsd: 0.025, timeoutMs: 25_000 },
  );
  if (!res.ok) return { ok: false, parsed: null, reason: res.reason };
  return { ok: true, parsed: parseAisaScrubbyVerifyResponse(res.data) };
}

export interface AisaGoogleHit {
  title: string;
  url: string;
  content: string;
}

export function parseAisaGoogleSearchResponse(payload: unknown, limit = 10): AisaGoogleHit[] {
  if (!payload || typeof payload !== 'object') return [];
  const obj = payload as Record<string, unknown>;
  const data = (obj.data && typeof obj.data === 'object' ? obj.data : obj) as Record<string, unknown>;
  const webPages = data.webPages && typeof data.webPages === 'object' ? (data.webPages as Record<string, unknown>) : null;
  const list = Array.isArray(data.organic_results)
    ? (data.organic_results as Array<Record<string, unknown>>)
    : Array.isArray(webPages?.value)
      ? (webPages!.value as Array<Record<string, unknown>>)
      : Array.isArray(data.organic)
        ? (data.organic as Array<Record<string, unknown>>)
        : [];
  return list
    .map((r) => ({
      title: String(r.title || r.name || '').trim(),
      url: String(r.link || r.url || '').trim(),
      content: String(r.snippet || r.mainText || r.description || r.content || '').trim(),
    }))
    .filter((r) => r.url.startsWith('http'))
    .slice(0, limit);
}

export async function aisaGoogleWebSearch(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  query: string,
  limit = 10,
): Promise<AisaGoogleHit[]> {
  if (!apiKey.trim() || isAisaInBalanceCooldown()) return [];
  const cleanQ = query.trim();
  if (!cleanQ) return [];

  // 1. Google SERP via AIsa SerpApi (Google Light)
  const serpApiRes = await executeAisaTool(
    pool,
    workspaceId,
    apiKey,
    'DATAFORSEO_AMAZON',
    'serpapi.google-light-search',
    {
      body: {
        q: cleanQ,
        engine: 'google_light',
        gl: 'us',
        hl: 'en',
        output: 'json',
      },
    },
    { maxCostUsd: 0.015, timeoutMs: 16_000 },
  );
  if (serpApiRes.ok) {
    // When SerpApi succeeded cleanly (even with 0 organic hits), do NOT double-charge Smart Search on a genuine miss
    return parseAisaGoogleSearchResponse(serpApiRes.data, limit);
  }
  if (serpApiRes.reason === 'INSUFFICIENT_BALANCE' || isAisaInBalanceCooldown(apiKey)) return [];

  // 2. AIsa Smart Search fallback only when SerpApi errored/failed
  const smartRes = await executeAisaTool(
    pool,
    workspaceId,
    apiKey,
    'DATAFORSEO_AMAZON',
    'any_search_apis_v1_search_smart',
    {
      q: cleanQ,
      count: 10,
    },
    { maxCostUsd: 0.015, timeoutMs: 16_000 },
  );
  if (!smartRes.ok) return [];
  return parseAisaGoogleSearchResponse(smartRes.data, limit);
}

export async function aisaVerifyEmail(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  email: string,
): Promise<{ ok: boolean; parsed: ParsedAisaVerifyVerdict | null; reason?: AisaToolCallResult['reason'] }> {
  const res = await executeAisaTool(
    pool,
    workspaceId,
    apiKey,
    'BOUNCEBAN_CATCHALL_VERIFIER',
    'task_people.verify_email',
    {
      'X-AISA-Max-Price-USD': '0.01',
      body: { input: { email } },
    },
    { maxCostUsd: 0.01, timeoutMs: 20_000 },
  );
  if (!res.ok) return { ok: false, parsed: null, reason: res.reason };
  return { ok: true, parsed: parseAisaVerifyEmailResponse(res.data) };
}

export async function aisaMillionVerifierVerify(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  email: string,
): Promise<{ ok: boolean; status: 'DELIVERABLE' | 'CATCH_ALL' | 'INVALID' | null; reason?: AisaToolCallResult['reason'] }> {
  const res = await executeAisaTool<{ result?: string }>(
    pool,
    workspaceId,
    apiKey,
    'MILLIONVERIFIER_VALIDATOR',
    'millionverifier.people-email-verify',
    { email, timeout: 10 },
    { maxCostUsd: 0.005, timeoutMs: 16_000 },
  );
  if (!res.ok || !res.data) return { ok: false, status: null, reason: res.reason };
  const result = String(res.data.result || '').toLowerCase();
  if (result === 'ok') return { ok: true, status: 'DELIVERABLE' };
  if (result === 'catch_all') return { ok: true, status: 'CATCH_ALL' };
  if (['invalid', 'disposable'].includes(result)) return { ok: true, status: 'INVALID' };
  return { ok: true, status: null };
}

export interface AisaApolloPerson {
  id?: string;
  name?: string;
  first_name?: string;
  last_name?: string;
  last_name_obfuscated?: string;
  title?: string;
  email?: string;
  email_status?: string;
  has_email?: boolean;
  linkedin_url?: string;
  organization?: { estimated_num_employees?: number; name?: string };
}

export async function aisaApolloPeopleSearch(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  domain: string,
  targetTitles: string[],
): Promise<{ ok: boolean; people: AisaApolloPerson[]; reason?: AisaToolCallResult['reason'] }> {
  const args: Record<string, unknown> = {
    'q_organization_domains_list[]': [domain],
    'person_seniorities[]': ['owner', 'founder', 'c_suite', 'vp', 'head', 'director'],
    page: 1,
    per_page: 8,
  };
  if (Array.isArray(targetTitles) && targetTitles.length > 0) {
    args['person_titles[]'] = targetTitles.slice(0, 12);
  }
  const res = await executeAisaTool<{ people?: AisaApolloPerson[] }>(
    pool,
    workspaceId,
    apiKey,
    'APOLLO_PEOPLE_WATERFALL',
    'post_apollo_mixed_people_api_search',
    args,
    { maxCostUsd: 0.025, timeoutMs: 18_000 },
  );
  if (!res.ok || !res.data) return { ok: false, people: [], reason: res.reason };
  return { ok: true, people: Array.isArray(res.data.people) ? res.data.people : [] };
}

export async function aisaApolloPeopleMatch(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  input: {
    id?: string;
    domain?: string;
    firstName?: string;
    lastName?: string;
    linkedinUrl?: string;
  },
): Promise<{ ok: boolean; person: AisaApolloPerson | null; reason?: AisaToolCallResult['reason'] }> {
  const body: Record<string, unknown> = { reveal_personal_emails: false };
  if (input.id) body.id = input.id;
  if (input.domain) body.domain = input.domain;
  if (input.firstName) body.first_name = input.firstName;
  if (input.lastName) body.last_name = input.lastName;
  if (input.linkedinUrl) body.linkedin_url = input.linkedinUrl;

  const res = await executeAisaTool<{ person?: AisaApolloPerson }>(
    pool,
    workspaceId,
    apiKey,
    'APOLLO_PEOPLE_WATERFALL',
    'post_apollo_people_match',
    { body },
    { maxCostUsd: 0.03, timeoutMs: 18_000 },
  );
  if (!res.ok || !res.data) return { ok: false, person: null, reason: res.reason };
  return { ok: true, person: res.data.person || null };
}

export interface AisaHunterEmail {
  value?: string;
  type?: string;
  confidence?: number;
  first_name?: string;
  last_name?: string;
  position?: string;
  linkedin?: string;
  verification?: { status?: string };
}

export async function aisaHunterDomainSearch(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  domain: string,
): Promise<{ ok: boolean; emails: AisaHunterEmail[]; reason?: AisaToolCallResult['reason'] }> {
  const res = await executeAisaTool<{ data?: { emails?: AisaHunterEmail[] } }>(
    pool,
    workspaceId,
    apiKey,
    'HUNTER_DOMAIN_FINDER',
    'hunter.domain-search',
    {
      body: {
        domain,
        type: 'personal',
        seniority: ['executive', 'senior'],
        limit: 10,
      },
    },
    { maxCostUsd: 0.04, timeoutMs: 18_000 },
  );
  if (!res.ok || !res.data) return { ok: false, emails: [], reason: res.reason };
  return { ok: true, emails: Array.isArray(res.data.data?.emails) ? res.data.data!.emails! : [] };
}

export async function aisaSearchCustomsShipments(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  query: {
    hsCode?: string;
    product?: string;
    importer?: string;
    exporter?: string;
    importerCountry?: string;
    limit?: number;
  },
): Promise<{ ok: boolean; rows: AisaTradeShipmentRow[]; reason?: AisaToolCallResult['reason'] }> {
  const effectiveLimit = Math.max(1, Math.min(30, query.limit ?? 10));
  const body: Record<string, unknown> = {
    limit: effectiveLimit,
    sort: 'date_desc',
  };
  if (query.hsCode) body.hs_code = query.hsCode;
  if (query.product) body.product = query.product;
  if (query.importer) body.importer = query.importer;
  if (query.exporter) body.exporter = query.exporter;
  if (query.importerCountry) body.importer_country = query.importerCountry;

  const res = await executeAisaTool(
    pool,
    workspaceId,
    apiKey,
    'CUSTOMS_BOL_ENGINE',
    'trade.shipments.search',
    { body },
    { maxCostUsd: Math.max(0.03, effectiveLimit * 0.006), timeoutMs: 22_000 },
  );
  if (!res.ok) return { ok: false, rows: [], reason: res.reason };
  return { ok: true, rows: parseAisaTradeShipmentsResponse(res.data) };
}

export async function aisaSearchTradeImporters(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  query: {
    hsCode?: string;
    product?: string;
    tradingWith?: string;
    importerCountry?: string;
    exporterCountry?: string;
    limit?: number;
  },
): Promise<{ ok: boolean; companies: AisaTradeCompanyRow[]; reason?: AisaToolCallResult['reason'] }> {
  const effectiveLimit = Math.max(1, Math.min(30, query.limit ?? 10));
  const body: Record<string, unknown> = {
    role: 'importer',
    exclude_forwarders: true,
    sort: 'shipments',
    limit: effectiveLimit,
  };
  if (query.hsCode) body.hs_code = query.hsCode;
  if (query.product) body.product = query.product;
  if (query.tradingWith) body.trading_with = query.tradingWith;
  if (query.importerCountry) body.importer_country = query.importerCountry;
  if (query.exporterCountry) body.exporter_country = query.exporterCountry;

  const res = await executeAisaTool(
    pool,
    workspaceId,
    apiKey,
    'CUSTOMS_BOL_ENGINE',
    'trade.companies.search',
    { body },
    { maxCostUsd: Math.max(0.05, effectiveLimit * 0.01), timeoutMs: 25_000 },
  );
  if (!res.ok) return { ok: false, companies: [], reason: res.reason };
  return { ok: true, companies: parseAisaTradeCompaniesResponse(res.data) };
}

export async function aisaGetTradeCompanyShipments(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  companyId: string,
  options: { product?: string; limit?: number } = {},
): Promise<{ ok: boolean; rows: AisaTradeShipmentRow[]; reason?: AisaToolCallResult['reason'] }> {
  const effectiveLimit = Math.max(1, Math.min(20, options.limit ?? 5));
  const args: Record<string, unknown> = {
    id: companyId,
    role: 'importer',
    sort: 'date_desc',
    limit: effectiveLimit,
  };
  if (options.product) args.product = options.product;

  const res = await executeAisaTool(
    pool,
    workspaceId,
    apiKey,
    'CUSTOMS_BOL_ENGINE',
    'trade.companies.id.shipments',
    args,
    { maxCostUsd: Math.max(0.03, effectiveLimit * 0.006), timeoutMs: 22_000 },
  );
  if (!res.ok) return { ok: false, rows: [], reason: res.reason };
  return { ok: true, rows: parseAisaTradeShipmentsResponse(res.data) };
}

export async function aisaGetTradeCompanyContacts(
  pool: pg.Pool,
  workspaceId: string,
  apiKey: string,
  companyId: string,
  options: { domain?: string; limit?: number; minEmailStatus?: 'verified' | 'risky' } = {},
): Promise<{ ok: boolean; domain: string; contacts: AisaTradeContactRow[]; reason?: AisaToolCallResult['reason'] }> {
  const effectiveLimit = Math.max(1, Math.min(10, options.limit ?? 3));
  const args: Record<string, unknown> = {
    id: companyId,
    department: 'purchasing,management,operations,quality',
    seniority: 'owner,c_level,executive,manager',
    min_email_status: options.minEmailStatus || 'verified',
    limit: effectiveLimit,
  };
  if (options.domain) args.domain = options.domain;

  const res = await executeAisaTool(
    pool,
    workspaceId,
    apiKey,
    'CUSTOMS_BOL_ENGINE',
    'trade.companies.id.contacts',
    args,
    { maxCostUsd: Math.max(0.05, effectiveLimit * 0.035), timeoutMs: 30_000 },
  );
  if (!res.ok) return { ok: false, domain: '', contacts: [], reason: res.reason };
  const parsed = parseAisaTradeContactsResponse(res.data);
  return { ok: true, domain: parsed.domain, contacts: parsed.contacts };
}
