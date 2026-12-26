import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import type pg from 'pg';
import { CATEGORY_LABELS, getConfig, sealSecret, SUPPORTED_CATEGORIES } from '../config.ts';
import { getAisaAccountStatus, getAisaApiKey } from '../lib/aisa-gateway.ts';
import { getBrowserRuntimeStatus } from '../lib/browser-fetch.ts';
import { getKeenableStatus } from '../lib/keenable.ts';
import { getAllCountryMarkets, getMarketsByCodes } from '../lib/country-markets.ts';
import { huntPeerFactoryBuyers, ingestCustomsRows, parseCustomsSpreadsheet } from '../connectors/customs-bol.ts';
import {
  mapTitleToSeniority,
  syncSearchRuntimeFromWorkspace,
  verifyEmailDeliverability,
  verifyOpportunityContacts,
} from '../connectors/people-waterfall.ts';
import { withTransaction } from '../db/pool.ts';
import { clearWorkspaceExclusionsCache, normalizeDomain, upsertContact } from '../lib/entity-gate.ts';
import { generateOpportunityPitch } from '../lib/pitch.ts';
import { clearScoringMetaCache, recalculateBrandOpportunity } from '../lib/scoring.ts';
import { MailError, approveAndDispatchMessage, pollImapRepliesAndBounces, saveAndVerifyMailbox } from '../services/mail.ts';
import { buildOpportunitiesFilter, exportWorkspaceOpportunities } from '../services/export.ts';
import {
  deepDiveTarget,
  finalizeBrandsPipeline,
  recomputeConnectorAttributionStats,
  refreshOpportunityIntelligence,
  runConnectorSync,
  startConnectorSyncAsync,
} from '../services/pipeline.ts';

const COOKIE_NAME = 'botein_v2_session';
const loginAttempts = new Map<string, { count: number; resetAt: number }>();
const analyticsRecomputeAt = new Map<string, number>();

interface CachedStaticAsset {
  mtimeMs: number;
  etag: string;
  mime: string;
  cacheControl: string;
  raw: Buffer;
  br: Buffer | null;
  gz: Buffer | null;
}
const staticAssetCache = new Map<string, CachedStaticAsset>();
const COMPRESSIBLE_EXTS = new Set(['.html', '.js', '.css', '.svg', '.json', '.xml', '.txt']);

function pickEncoding(req: IncomingMessage | undefined): 'br' | 'gzip' | null {
  const raw = String(req?.headers?.['accept-encoding'] || '');
  if (!raw) return null;
  if (raw.includes('br')) return 'br';
  if (raw.includes('gzip')) return 'gzip';
  return null;
}

const SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'strict-origin-when-cross-origin',
};

function pruneLoginAttempts(now: number): void {
  if (loginAttempts.size <= 500) return;
  for (const [k, v] of loginAttempts) {
    if (v.resetAt <= now) loginAttempts.delete(k);
  }
  if (loginAttempts.size > 2000) {
    let drop = loginAttempts.size - 1000;
    for (const k of loginAttempts.keys()) {
      loginAttempts.delete(k);
      if (--drop <= 0) break;
    }
  }
}

function assertLoginRateLimit(key: string): void {
  const now = Date.now();
  pruneLoginAttempts(now);
  const entry = loginAttempts.get(key);
  if (entry && entry.resetAt > now && entry.count >= 12) {
    throw new HttpError(429, '登录尝试过于频繁，请 5 分钟后再试');
  }
  if (!entry || entry.resetAt <= now) {
    loginAttempts.set(key, { count: 1, resetAt: now + 5 * 60_000 });
  } else {
    entry.count++;
  }
}

function assertOwnerRole(actor: SessionActor): void {
  if (actor.role !== 'OWNER') {
    throw new HttpError(403, '仅工作区负责人 (OWNER) 可执行此管理操作');
  }
}

export interface SessionActor {
  userId: string;
  workspaceId: string;
  username: string;
  displayName: string;
  role: 'OWNER' | 'MEMBER';
}

function hashPassword(password: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString('hex');
  return `scrypt:${salt}:${hash}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split(':');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const derived = scryptSync(password, parts[1], 64, { N: 16384, r: 8, p: 1 });
  const expected = Buffer.from(parts[2], 'hex');
  return derived.length === expected.length && timingSafeEqual(derived, expected);
}

function parseCookies(req: IncomingMessage): Record<string, string> {
  const raw = req.headers.cookie || '';
  const out: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

async function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage, maxBytes = 6 * 1024 * 1024): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw new HttpError(413, '请求体过大 (超过 6MB 限制)');
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new HttpError(400, '请求体 JSON 格式无效');
  }
}

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function json(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
  req?: IncomingMessage,
) {
  const raw = Buffer.from(JSON.stringify(payload), 'utf8');
  const enc = raw.byteLength >= 1024 ? pickEncoding(req) : null;
  let body: Buffer = raw;
  const encHeaders: Record<string, string> = {};
  if (enc === 'br') {
    body = brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 4 } });
    encHeaders['Content-Encoding'] = 'br';
    encHeaders['Vary'] = 'Accept-Encoding';
  } else if (enc === 'gzip') {
    body = gzipSync(raw, { level: 5 });
    encHeaders['Content-Encoding'] = 'gzip';
    encHeaders['Vary'] = 'Accept-Encoding';
  }
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': String(body.byteLength),
    ...SECURITY_HEADERS,
    ...encHeaders,
    ...headers,
  });
  res.end(body);
}

async function resolveSession(pool: pg.Pool, req: IncomingMessage): Promise<SessionActor | null> {
  const cookies = parseCookies(req);
  const token = cookies[COOKIE_NAME];
  if (!token) return null;
  const tokenHash = createHash('sha256').update(token).digest('hex');
  const res = await pool.query<{
    user_id: string;
    workspace_id: string;
    username: string;
    display_name: string;
    role: 'OWNER' | 'MEMBER';
  }>(
    `SELECT u.id AS user_id, s.workspace_id, u.username, u.display_name, u.role
     FROM user_sessions s
     JOIN users u ON u.id = s.user_id
     WHERE s.token_hash = $1 AND s.expires_at > NOW() AND u.status = 'ACTIVE'`,
    [tokenHash],
  );
  const row = res.rows[0];
  if (!row) return null;
  return {
    userId: row.user_id,
    workspaceId: row.workspace_id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
  };
}

async function createSessionCookie(pool: pg.Pool, userId: string, workspaceId: string, req?: IncomingMessage): Promise<string> {
  const token = randomBytes(32).toString('hex');
  const tokenHash = createHash('sha256').update(token).digest('hex');
  await pool.query(
    `INSERT INTO user_sessions (token_hash, user_id, workspace_id, expires_at)
     VALUES ($1, $2, $3, NOW() + INTERVAL '30 days')`,
    [tokenHash, userId, workspaceId],
  );
  const isHttps = String(req?.headers['x-forwarded-proto'] || '').toLowerCase() === 'https';
  return `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Lax;${isHttps ? ' Secure;' : ''} Path=/; Max-Age=${30 * 86400}`;
}

export async function handleApiRequest(
  pool: pg.Pool,
  defaultWorkspaceId: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const url = new URL(req.url || '/', 'http://localhost');
  if (!url.pathname.startsWith('/api/v2')) return false;

  const route = url.pathname.slice('/api/v2'.length) || '/';
  const method = (req.method || 'GET').toUpperCase();

  try {
    if (route === '/health' && method === 'GET') {
      await pool.query('SELECT 1');
      json(res, 200, {
        ok: true,
        version: '2.0.0',
        browser_renderer: getBrowserRuntimeStatus(),
        search_engine: getKeenableStatus(),
      });
      return true;
    }

    // Auth endpoints
    if (route === '/auth/session' && method === 'GET') {
      const actor = await resolveSession(pool, req);
      const userCount = Number((await pool.query<{ n: string }>('SELECT count(*) AS n FROM users')).rows[0].n);
      if (!actor) {
        json(res, 200, { authenticated: false, needsSetup: userCount === 0 });
        return true;
      }
      const ws = (
        await pool.query<{ name: string; slug: string; monthly_api_budget_usd: string; spent_this_month_usd: string }>(
          'SELECT name, slug, monthly_api_budget_usd, spent_this_month_usd FROM workspaces WHERE id = $1',
          [actor.workspaceId],
        )
      ).rows[0];
      json(res, 200, {
        authenticated: true,
        needsSetup: false,
        user: actor,
        workspace: {
          id: actor.workspaceId,
          name: ws?.name || 'LANCCO',
          slug: ws?.slug || 'lancco',
          monthly_api_budget_usd: Number(ws?.monthly_api_budget_usd || 150),
          spent_this_month_usd: Number(ws?.spent_this_month_usd || 0),
        },
        categories: CATEGORY_LABELS,
      });
      return true;
    }

    if (route === '/auth/setup' && method === 'POST') {
      const userCount = Number((await pool.query<{ n: string }>('SELECT count(*) AS n FROM users')).rows[0].n);
      if (userCount > 0) throw new HttpError(409, '工作区管理员已初始化，请直接登录');
      const body = await readJsonBody<{ username?: string; password?: string; display_name?: string; email?: string }>(req);
      const username = String(body.username || 'owner').trim().toLowerCase();
      const password = String(body.password || '');
      if (password.length < 6) throw new HttpError(422, '密码长度至少为 6 位');

      const ins = await pool.query<{ id: string }>(
        `INSERT INTO users (workspace_id, username, display_name, email, password_hash, role)
         VALUES ($1, $2, $3, $4, $5, 'OWNER') RETURNING id`,
        [defaultWorkspaceId, username, String(body.display_name || 'LANCCO Owner').trim(), String(body.email || '').trim(), hashPassword(password)],
      );
      const cookie = await createSessionCookie(pool, ins.rows[0].id, defaultWorkspaceId, req);
      json(res, 201, { ok: true }, { 'Set-Cookie': cookie });
      return true;
    }

    if (route === '/auth/login' && method === 'POST') {
      const body = await readJsonBody<{ username?: string; password?: string }>(req);
      const username = String(body.username || '').trim().toLowerCase();
      const password = String(body.password || '');
      const clientIp = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'local').split(',')[0].trim();
      assertLoginRateLimit(`${clientIp}:${username}`);
      const u = (
        await pool.query<{ id: string; workspace_id: string; password_hash: string; status: string }>(
          'SELECT id, workspace_id, password_hash, status FROM users WHERE username = $1 LIMIT 1',
          [username],
        )
      ).rows[0];
      if (!u || u.status !== 'ACTIVE' || !verifyPassword(password, u.password_hash)) {
        throw new HttpError(401, '账号或密码不正确');
      }
      loginAttempts.delete(`${clientIp}:${username}`);
      const cookie = await createSessionCookie(pool, u.id, u.workspace_id, req);
      json(res, 200, { ok: true }, { 'Set-Cookie': cookie });
      return true;
    }

    if (route === '/auth/logout' && method === 'POST') {
      const cookies = parseCookies(req);
      if (cookies[COOKIE_NAME]) {
        const hash = createHash('sha256').update(cookies[COOKIE_NAME]).digest('hex');
        await pool.query('DELETE FROM user_sessions WHERE token_hash = $1', [hash]);
      }
      json(res, 200, { ok: true }, { 'Set-Cookie': `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` });
      return true;
    }

    // All endpoints below require authenticated session
    const actor = await resolveSession(pool, req);
    if (!actor) throw new HttpError(401, '请先登录工作区');
    const wsId = actor.workspaceId;

    // 0. Account Password & Internal Team Member Management
    if (route === '/auth/password' && method === 'POST') {
      const body = await readJsonBody<{ current_password?: string; new_password?: string }>(req);
      const currentPassword = String(body.current_password || '');
      const newPassword = String(body.new_password || '');
      if (newPassword.length < 8) {
        throw new HttpError(422, '新密码长度至少为 8 位');
      }
      const userRow = (
        await pool.query<{ password_hash: string }>(
          'SELECT password_hash FROM users WHERE id = $1 AND workspace_id = $2',
          [actor.userId, wsId],
        )
      ).rows[0];
      if (!userRow || !verifyPassword(currentPassword, userRow.password_hash)) {
        throw new HttpError(401, '当前密码不正确');
      }
      await pool.query('UPDATE users SET password_hash = $1 WHERE id = $2 AND workspace_id = $3', [
        hashPassword(newPassword),
        actor.userId,
        wsId,
      ]);
      const cookies = parseCookies(req);
      const currentTokenHash = cookies[COOKIE_NAME]
        ? createHash('sha256').update(cookies[COOKIE_NAME]).digest('hex')
        : '';
      if (currentTokenHash) {
        await pool.query('DELETE FROM user_sessions WHERE user_id = $1 AND token_hash <> $2', [
          actor.userId,
          currentTokenHash,
        ]);
      }
      json(res, 200, { ok: true });
      return true;
    }

    if (route === '/users' && method === 'GET') {
      assertOwnerRole(actor);
      const rows = (
        await pool.query(
          `SELECT id, username, display_name, email, role, status, created_at
           FROM users
           WHERE workspace_id = $1
           ORDER BY (role = 'OWNER') DESC, created_at ASC`,
          [wsId],
        )
      ).rows;
      json(res, 200, { items: rows });
      return true;
    }

    if (route === '/users' && method === 'POST') {
      assertOwnerRole(actor);
      const body = await readJsonBody<{
        username?: string;
        display_name?: string;
        email?: string;
        password?: string;
        role?: string;
      }>(req);
      const username = String(body.username || '').trim().toLowerCase();
      if (!/^[a-z0-9._-]{2,32}$/.test(username)) {
        throw new HttpError(422, '账号名需为 2-32 位小写字母、数字或 ._- 组合');
      }
      const password = String(body.password || '');
      if (password.length < 8) {
        throw new HttpError(422, '初始密码长度至少为 8 位');
      }
      const role = body.role === 'OWNER' ? 'OWNER' : 'MEMBER';
      const displayName = String(body.display_name || username).trim().slice(0, 80);
      const email = String(body.email || '').trim().toLowerCase().slice(0, 120);

      const exists = await pool.query('SELECT 1 FROM users WHERE workspace_id = $1 AND username = $2 LIMIT 1', [
        wsId,
        username,
      ]);
      if (exists.rows.length > 0) {
        throw new HttpError(409, `账号 ${username} 已存在`);
      }

      const created = (
        await pool.query(
          `INSERT INTO users (workspace_id, username, display_name, email, password_hash, role, status)
           VALUES ($1, $2, $3, $4, $5, $6, 'ACTIVE')
           RETURNING id, username, display_name, email, role, status, created_at`,
          [wsId, username, displayName, email, hashPassword(password), role],
        )
      ).rows[0];
      json(res, 201, created);
      return true;
    }

    const userPatchMatch = route.match(/^\/users\/([0-9a-f-]+)$/i);
    if (userPatchMatch && method === 'PATCH') {
      assertOwnerRole(actor);
      const targetUserId = userPatchMatch[1];
      const body = await readJsonBody<{
        status?: string;
        role?: string;
        display_name?: string;
        email?: string;
        new_password?: string;
      }>(req);

      const target = (
        await pool.query<{ id: string; role: 'OWNER' | 'MEMBER'; status: 'ACTIVE' | 'DISABLED' }>(
          'SELECT id, role, status FROM users WHERE id = $1 AND workspace_id = $2',
          [targetUserId, wsId],
        )
      ).rows[0];
      if (!target) throw new HttpError(404, '成员不存在');

      const nextStatus =
        body.status === 'ACTIVE' || body.status === 'DISABLED' ? body.status : target.status;
      const nextRole =
        body.role === 'OWNER' || body.role === 'MEMBER' ? body.role : target.role;

      if (target.role === 'OWNER' && target.status === 'ACTIVE' && (nextRole !== 'OWNER' || nextStatus !== 'ACTIVE')) {
        const ownerCount = Number(
          (
            await pool.query<{ n: string }>(
              `SELECT count(*)::text AS n FROM users
               WHERE workspace_id = $1 AND role = 'OWNER' AND status = 'ACTIVE'`,
              [wsId],
            )
          ).rows[0]?.n || 0,
        );
        if (ownerCount <= 1) {
          throw new HttpError(422, '工作区至少需要保留一名启用状态的负责人 (OWNER)');
        }
      }

      const updates: string[] = [];
      const vals: unknown[] = [targetUserId, wsId];
      if (body.status === 'ACTIVE' || body.status === 'DISABLED') {
        vals.push(nextStatus);
        updates.push(`status = $${vals.length}`);
      }
      if (body.role === 'OWNER' || body.role === 'MEMBER') {
        vals.push(nextRole);
        updates.push(`role = $${vals.length}`);
      }
      if (typeof body.display_name === 'string' && body.display_name.trim()) {
        vals.push(body.display_name.trim().slice(0, 80));
        updates.push(`display_name = $${vals.length}`);
      }
      if (typeof body.email === 'string') {
        vals.push(body.email.trim().toLowerCase().slice(0, 120));
        updates.push(`email = $${vals.length}`);
      }
      let shouldRevokeSessions = nextStatus === 'DISABLED';
      if (typeof body.new_password === 'string' && body.new_password.length > 0) {
        if (body.new_password.length < 8) {
          throw new HttpError(422, '重置密码长度至少为 8 位');
        }
        vals.push(hashPassword(body.new_password));
        updates.push(`password_hash = $${vals.length}`);
        shouldRevokeSessions = true;
      }

      if (updates.length === 0) {
        throw new HttpError(422, '未提供任何可更新的字段');
      }

      const updated = (
        await pool.query(
          `UPDATE users SET ${updates.join(', ')}
           WHERE id = $1 AND workspace_id = $2
           RETURNING id, username, display_name, email, role, status, created_at`,
          vals,
        )
      ).rows[0];

      if (shouldRevokeSessions) {
        await pool.query('DELETE FROM user_sessions WHERE user_id = $1', [targetUserId]);
      }

      json(res, 200, updated);
      return true;
    }

    // 1. Instant 60s Deep-Dive
    if (route === '/deep-dive' && method === 'POST') {
      const body = await readJsonBody<{ target?: string }>(req);
      const result = await deepDiveTarget(pool, wsId, String(body.target || ''));
      json(res, 200, result);
      return true;
    }

    // 2. Customs BOL Upload (CSV / XLSX base64 or text)
    if (route === '/customs/import' && method === 'POST') {
      const body = await readJsonBody<{
        filename?: string;
        content_base64?: string;
        csv_text?: string;
        peer_filter?: string;
        resolve_domains?: boolean;
      }>(req);
      let buf: Buffer;
      if (body.content_base64) {
        buf = Buffer.from(body.content_base64, 'base64');
      } else if (body.csv_text) {
        buf = Buffer.from(body.csv_text, 'utf8');
      } else {
        throw new HttpError(422, '请上传 CSV/XLSX 提单文件');
      }
      const rows = parseCustomsSpreadsheet(buf);
      if (rows.length === 0) {
        throw new HttpError(422, '未能识别有效的收货人 (Consignee) 与发货人 (Shipper) 列');
      }
      const ingested = await ingestCustomsRows(pool, wsId, rows, {
        sourceRef: body.filename || 'MANUAL_UPLOAD',
        resolveDomains: body.resolve_domains !== false,
        peerFilter: body.peer_filter || '',
      });
      const finalized = await finalizeBrandsPipeline(pool, wsId, ingested.changedIds, {
        createdIds: ingested.createdIds,
        enrichContacts: true,
        enrichCustoms: false,
        enrichAmazon: false,
      });
      json(res, 200, { ...ingested, ...finalized });
      return true;
    }

    // 3. Opportunities / Battlecard Inbox
    if (route === '/opportunities' && method === 'GET') {
      const filters = {
        status: url.searchParams.get('status') || 'ACTIVE_BATTLE',
        segment: url.searchParams.get('segment') || 'ALL',
        category: url.searchParams.get('category') || 'ALL',
        signal: url.searchParams.get('signal') || 'ALL',
        country: url.searchParams.get('country') || 'ALL',
        has_email: url.searchParams.get('has_email') || '',
        q: url.searchParams.get('q') || '',
      };
      const sortParam = url.searchParams.get('sort') || 'score';
      const orderBySql =
        sortParam === 'updated'
          ? 'o.updated_at DESC, o.total_score DESC'
          : sortParam === 'rank'
            ? 'bmr.raw_rank ASC NULLS LAST, o.total_score DESC'
            : 'o.total_score DESC, o.updated_at DESC';

      const { whereSql, params } = buildOpportunitiesFilter(wsId, filters);

      const sql = `
        SELECT
          o.id, o.brand_id, o.primary_category, o.recommended_categories, o.total_score,
          o.icp_fit_score, o.supply_openness_score, o.timing_signal_score, o.reachability_score,
          o.why_now_summary, o.status, o.primary_source_attribution, o.next_followup_at, o.updated_at,
          b.canonical_name AS brand_name, b.normalized_domain, b.website, b.icp_segment, b.hq_country,
          b.estimated_monthly_units, b.storefront_platform, b.discovery_sources,
          sc.title AS solution_title, sc.code AS solution_code,
          bmr.country_code AS ranked_country,
          bmr.raw_rank AS local_market_rank,
          bmr.challenger_rank AS local_challenger_rank,
          bmr.local_origin_status AS local_origin_status,
          COALESCE(sku_agg.cnt, 0)::int AS sku_count,
          COALESCE(ship_agg.cnt, 0)::int AS shipment_count,
          bc.deliverability AS best_contact_status,
          ts.signal_type AS top_signal_type
        FROM opportunities o
        JOIN brands b ON b.id = o.brand_id AND b.workspace_id = o.workspace_id
        LEFT JOIN factory_solution_cards sc ON sc.id = o.matched_solution_card_id
        LEFT JOIN LATERAL (
          SELECT r.country_code, r.raw_rank, r.challenger_rank, r.local_origin_status
          FROM brand_market_rankings r
          WHERE r.brand_id = b.id AND r.workspace_id = o.workspace_id
          ORDER BY r.raw_rank ASC
          LIMIT 1
        ) bmr ON TRUE
        LEFT JOIN LATERAL (
          SELECT count(*)::int AS cnt FROM brand_skus k WHERE k.brand_id = b.id
        ) sku_agg ON TRUE
        LEFT JOIN LATERAL (
          SELECT count(*)::int AS cnt FROM customs_shipments cs WHERE cs.brand_id = b.id
        ) ship_agg ON TRUE
        LEFT JOIN LATERAL (
          SELECT c.deliverability
          FROM contacts c
          WHERE c.brand_id = b.id
            AND COALESCE(c.rejected_by_user, FALSE) = FALSE
            AND c.deliverability NOT IN ('INVALID','CS_BLOCKED')
            AND c.seniority_role <> 'OTHER_IRRELEVANT'
          ORDER BY (c.deliverability='DELIVERABLE') DESC,
                   (c.seniority_role IN ('FOUNDER','OPS_SUPPLY_CHAIN','SOURCING','PRODUCT_DEV','BUYER')) DESC,
                   (c.email <> '') DESC
          LIMIT 1
        ) bc ON TRUE
        LEFT JOIN LATERAL (
          SELECT s.signal_type
          FROM commercial_signals s
          WHERE s.brand_id = b.id
          ORDER BY s.severity_score DESC
          LIMIT 1
        ) ts ON TRUE
        WHERE ${whereSql}
        ORDER BY ${orderBySql}
        LIMIT 120`;

      const statusCountFilter = buildOpportunitiesFilter(wsId, { ...filters, status: 'ALL' });
      const countryCountFilter = buildOpportunitiesFilter(wsId, { ...filters, country: 'ALL' });

      const [rowsRes, countsRes, countryCountsRes] = await Promise.all([
        pool.query(sql, params),
        pool.query<{ status: string; n: string }>(
          `SELECT o.status, count(*)::text AS n
           FROM opportunities o
           JOIN brands b ON b.id = o.brand_id AND b.workspace_id = o.workspace_id
           WHERE ${statusCountFilter.whereSql}
           GROUP BY o.status`,
          statusCountFilter.params,
        ),
        pool.query<{ code: string; n: string }>(
          `WITH filtered_opps AS (
             SELECT o.id, o.brand_id, UPPER(COALESCE(b.hq_country, 'US')) AS hq_code
             FROM opportunities o
             JOIN brands b ON b.id = o.brand_id AND b.workspace_id = o.workspace_id
             WHERE ${countryCountFilter.whereSql}
           ),
           opp_countries AS (
             SELECT id, hq_code AS code FROM filtered_opps
             UNION
             SELECT fo.id, UPPER(bmr.country_code) AS code
             FROM filtered_opps fo
             JOIN brand_market_rankings bmr ON bmr.brand_id = fo.brand_id AND bmr.workspace_id = $1
           )
           SELECT code, count(DISTINCT id)::text AS n
           FROM opp_countries
           GROUP BY code`,
          countryCountFilter.params,
        ),
      ]);

      const counts: Record<string, number> = {};
      for (const r of countsRes.rows) counts[r.status] = Number(r.n);

      const country_counts: Record<string, number> = {};
      for (const r of countryCountsRes.rows) country_counts[r.code] = Number(r.n);

      json(res, 200, { items: rowsRes.rows, counts, country_counts }, {}, req);
      return true;
    }

    if (route === '/opportunities/export' && method === 'GET') {
      const fmtRaw = (url.searchParams.get('format') || 'xlsx').toLowerCase();
      const format = fmtRaw === 'csv' ? 'csv' : 'xlsx';
      const exported = await exportWorkspaceOpportunities(
        pool,
        wsId,
        {
          status: url.searchParams.get('status') || 'ACTIVE_BATTLE',
          segment: url.searchParams.get('segment') || 'ALL',
          category: url.searchParams.get('category') || 'ALL',
          signal: url.searchParams.get('signal') || 'ALL',
          country: url.searchParams.get('country') || 'ALL',
          has_email: url.searchParams.get('has_email') || '',
          q: url.searchParams.get('q') || '',
        },
        format,
      );

      res.writeHead(200, {
        'Content-Type': exported.contentType,
        'Content-Disposition': `attachment; filename="${exported.filename}"`,
        'Content-Length': String(exported.buffer.byteLength),
        'Cache-Control': 'no-store',
      });
      res.end(exported.buffer);
      return true;
    }

    const oppDetailMatch = route.match(/^\/opportunities\/([0-9a-f-]+)$/i);
    if (oppDetailMatch && method === 'GET') {
      const oppId = oppDetailMatch[1];
      const opp = (
        await pool.query(
          `SELECT o.*, sc.title AS solution_title, sc.code AS solution_code, sc.english_pitch_hook,
                  sc.moq_quantity, sc.moq_unit, sc.lead_time_days, sc.key_specs
           FROM opportunities o
           LEFT JOIN factory_solution_cards sc ON sc.id = o.matched_solution_card_id
           WHERE o.id = $1 AND o.workspace_id = $2`,
          [oppId, wsId],
        )
      ).rows[0];
      if (!opp) throw new HttpError(404, '商机不存在');

      const [
        brandRes,
        skusRes,
        shipmentsRes,
        signalsRes,
        contactsRes,
        messagesRes,
        marketRankingsRes,
        allCardsRes,
        senderRes,
      ] = await Promise.all([
        pool.query('SELECT * FROM brands WHERE id = $1 AND workspace_id = $2', [opp.brand_id, wsId]),
        pool.query('SELECT * FROM brand_skus WHERE brand_id = $1 AND workspace_id = $2 ORDER BY observed_at DESC', [opp.brand_id, wsId]),
        pool.query('SELECT * FROM customs_shipments WHERE brand_id = $1 AND workspace_id = $2 ORDER BY arrival_date DESC NULLS LAST', [opp.brand_id, wsId]),
        pool.query('SELECT * FROM commercial_signals WHERE brand_id = $1 AND workspace_id = $2 ORDER BY severity_score DESC, observed_at DESC', [opp.brand_id, wsId]),
        pool.query(
          `SELECT * FROM contacts
           WHERE brand_id = $1 AND workspace_id = $2
             AND COALESCE(rejected_by_user, FALSE) = FALSE
           ORDER BY
             (seniority_role = 'OTHER_IRRELEVANT') ASC,
             (COALESCE(tenure_status, 'UNCONFIRMED') = 'LIKELY_DEPARTED') ASC,
             (deliverability IN ('INVALID','CS_BLOCKED')) ASC,
             (deliverability='DELIVERABLE') DESC,
             (seniority_role IN ('FOUNDER','OPS_SUPPLY_CHAIN','SOURCING','PRODUCT_DEV','BUYER')) DESC,
             (email <> '') DESC,
             COALESCE(confidence_score, 50) DESC,
             created_at ASC`,
          [opp.brand_id, wsId],
        ),
        pool.query(
          'SELECT * FROM outreach_messages WHERE opportunity_id = $1 AND workspace_id = $2 ORDER BY step_number, channel, sent_at DESC NULLS LAST, created_at DESC',
          [oppId, wsId],
        ),
        pool.query(
          'SELECT * FROM brand_market_rankings WHERE brand_id = $1 AND workspace_id = $2 ORDER BY raw_rank ASC',
          [opp.brand_id, wsId],
        ),
        pool.query('SELECT * FROM factory_solution_cards WHERE workspace_id = $1 AND active = TRUE ORDER BY code', [wsId]),
        pool.query<{ sender_email: string }>(
          `SELECT sender_email FROM mail_accounts WHERE workspace_id = $1 AND user_id = $2 AND enabled
             AND last_status IN ('VERIFIED','IMAP_ERROR') ORDER BY updated_at DESC, id LIMIT 1`,
          [wsId, actor.userId],
        ),
      ]);

      const brand = brandRes.rows[0];
      const nearMatches = brand?.normalized_name
        ? (
            await pool.query(
              `SELECT b.id, b.canonical_name, b.normalized_domain, o.id AS opportunity_id, similarity(b.normalized_name, $3) AS sim
               FROM brands b
               LEFT JOIN opportunities o ON o.brand_id = b.id
               WHERE b.workspace_id = $1 AND b.id <> $2 AND similarity(b.normalized_name, $3) >= 0.65
               ORDER BY sim DESC LIMIT 3`,
              [wsId, brand.id, brand.normalized_name],
            )
          ).rows
        : [];

      json(
        res,
        200,
        {
          sender_email: senderRes.rows[0]?.sender_email ?? null,
          opportunity: opp,
          brand,
          skus: skusRes.rows,
          shipments: shipmentsRes.rows,
          signals: signalsRes.rows,
          contacts: contactsRes.rows,
          messages: messagesRes.rows,
          market_rankings: marketRankingsRes.rows,
          all_solution_cards: allCardsRes.rows,
          near_matches: nearMatches,
        },
        {},
        req,
      );
      return true;
    }

    const oppCardMatch = route.match(/^\/opportunities\/([0-9a-f-]+)\/solution-card$/i);
    if (oppCardMatch && method === 'POST') {
      const oppId = oppCardMatch[1];
      const body = await readJsonBody<{ solution_card_id?: string }>(req);
      if (!body.solution_card_id) throw new HttpError(422, '缺少方案卡 ID');
      const cardCheck = await pool.query<{ id: string }>(
        'SELECT id FROM factory_solution_cards WHERE id = $1 AND workspace_id = $2',
        [body.solution_card_id, wsId],
      );
      if (cardCheck.rows.length === 0) throw new HttpError(404, '方案卡不存在或不属于当前工作区');
      await pool.query(
        'UPDATE opportunities SET matched_solution_card_id = $3, updated_at = NOW() WHERE id = $1 AND workspace_id = $2',
        [oppId, wsId, body.solution_card_id],
      );
      const pitch = await generateOpportunityPitch(pool, wsId, oppId);
      json(res, 200, { ok: true, pitch });
      return true;
    }

    const oppRegenMatch = route.match(/^\/opportunities\/([0-9a-f-]+)\/regenerate-pitch$/i);
    if (oppRegenMatch && method === 'POST') {
      const body = await readJsonBody<{ contact_id?: string; step_number?: 1 | 2 | 3; language?: 'en' | 'local' }>(req);
      const stepNum = body.step_number === 2 || body.step_number === 3 ? body.step_number : 1;
      const pitch = await generateOpportunityPitch(pool, wsId, oppRegenMatch[1], {
        contactId: body.contact_id || undefined,
        stepNumber: stepNum,
        language: body.language === 'local' ? 'local' : 'en',
      });
      json(res, 200, { ok: true, pitch });
      return true;
    }

    const oppFollowupMatch = route.match(/^\/opportunities\/([0-9a-f-]+)\/followup-draft$/i);
    if (oppFollowupMatch && method === 'POST') {
      const body = await readJsonBody<{ step_number?: 2 | 3; contact_id?: string }>(req);
      const stepNum: 2 | 3 = body.step_number === 3 ? 3 : 2;
      const pitch = await generateOpportunityPitch(pool, wsId, oppFollowupMatch[1], {
        contactId: body.contact_id || undefined,
        stepNumber: stepNum,
      });
      json(res, 200, { ok: true, pitch });
      return true;
    }

    const oppRefreshMatch = route.match(/^\/opportunities\/([0-9a-f-]+)\/refresh$/i);
    if (oppRefreshMatch && method === 'POST') {
      const result = await refreshOpportunityIntelligence(pool, wsId, oppRefreshMatch[1]);
      json(res, 200, result);
      return true;
    }

    const oppStageMatch = route.match(/^\/opportunities\/([0-9a-f-]+)\/stage$/i);
    if (oppStageMatch && method === 'POST') {
      const body = await readJsonBody<{ status?: string; reply_sentiment?: string; reply_snippet?: string }>(req);
      const allowed = ['READY_FOR_BATTLE', 'HIGH_FIT_NEEDS_CONTACT', 'WATCHLIST', 'SENT', 'FOLLOW_UP_DUE', 'REPLIED', 'MEETING', 'SAMPLE', 'QUOTATION', 'WON', 'LOST'];
      if (!body.status || !allowed.includes(body.status)) throw new HttpError(422, '无效商机阶段');
      const manualReply = body.status === 'REPLIED';
      if (manualReply && body.reply_sentiment !== undefined && !['POSITIVE','NEUTRAL','NEGATIVE'].includes(body.reply_sentiment)) {
        throw new HttpError(422, '无效回复类型');
      }
      await withTransaction(pool, async db => {
        const changed = await db.query(
          `UPDATE opportunities SET status = $3, updated_at = NOW(),
             disqualify_reason = CASE WHEN status = 'DISQUALIFIED' THEN '' ELSE disqualify_reason END,
             next_followup_at = CASE WHEN $3 = 'REPLIED' THEN NULL ELSE next_followup_at END
           WHERE id = $1 AND workspace_id = $2`, [oppStageMatch[1], wsId, body.status],
        );
        if (!changed.rowCount) throw new HttpError(404, '商机不存在');
        if (manualReply) {
          const reply = await db.query(
            `UPDATE outreach_messages SET status = 'REPLIED',
               reply_sentiment = COALESCE($3, NULLIF(reply_sentiment, 'NONE'), 'NEUTRAL'),
               reply_snippet = COALESCE($4, NULLIF(reply_snippet, ''), '人工记录客户回复'),
               replied_at = COALESCE(replied_at, NOW()), updated_at = NOW()
             WHERE id = (SELECT id FROM outreach_messages WHERE opportunity_id = $1 AND workspace_id = $2
               AND sent_at IS NOT NULL AND status IN ('SENT','REPLIED')
               ORDER BY (channel = 'EMAIL') DESC, sent_at DESC, id LIMIT 1) AND status IN ('SENT','REPLIED')`,
            [oppStageMatch[1], wsId, body.reply_sentiment, body.reply_snippet?.trim() || null],
          );
          if (!reply.rowCount) throw new HttpError(409, '没有可记录回复的邮件或 LinkedIn 触达');
        }
      });
      if (manualReply) await recomputeConnectorAttributionStats(pool, wsId);
      json(res, 200, { ok: true });
      return true;
    }

    const oppDisqMatch = route.match(/^\/opportunities\/([0-9a-f-]+)\/disqualify$/i);
    if (oppDisqMatch && method === 'POST') {
      const body = await readJsonBody<{ category?: string; reason?: string; train_filter?: boolean }>(req);
      const oppRow = (
        await pool.query<{ brand_id: string }>('SELECT brand_id FROM opportunities WHERE id = $1 AND workspace_id = $2', [
          oppDisqMatch[1],
          wsId,
        ])
      ).rows[0];
      if (!oppRow) throw new HttpError(404, '商机不存在');

      const nextSeg =
        body.category === 'EXCLUDED_GIANT'
          ? 'EXCLUDED_GIANT'
          : body.category === 'SELF_MANUFACTURER'
            ? 'SELF_MANUFACTURER'
            : body.category === 'BELOW_MOQ'
              ? 'BELOW_MOQ'
              : 'REJECTED';
      const reason = String(body.reason || body.category || '人工排除').trim();

      const brand = (
        await pool.query<{ normalized_domain: string | null; normalized_name: string }>(
          `UPDATE brands SET icp_segment = $3, exclusion_reason = $4, updated_at = NOW()
           WHERE id = $1 AND workspace_id = $2 RETURNING normalized_domain, normalized_name`,
          [oppRow.brand_id, wsId, nextSeg, reason],
        )
      ).rows[0];

      if (body.train_filter && brand) {
        const pattern = brand.normalized_domain || brand.normalized_name;
        if (pattern) {
          await pool.query(
            `UPDATE workspaces
             SET excluded_brand_patterns = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(excluded_brand_patterns || ARRAY[$2]::text[]) AS x))
             WHERE id = $1`,
            [wsId, pattern],
          );
          clearWorkspaceExclusionsCache(wsId);
        }
      }

      await pool.query(
        `UPDATE opportunities SET status = 'DISQUALIFIED', disqualify_reason = $3, updated_at = NOW()
         WHERE id = $1 AND workspace_id = $2`,
        [oppDisqMatch[1], wsId, reason],
      );
      await pool.query(
        `DELETE FROM outreach_messages WHERE workspace_id = $1 AND opportunity_id = $2 AND status = 'DRAFT'`,
        [wsId, oppDisqMatch[1]],
      );
      await recomputeConnectorAttributionStats(pool, wsId);
      json(res, 200, { ok: true });
      return true;
    }

    const oppContactMatch = route.match(/^\/opportunities\/([0-9a-f-]+)\/contacts$/i);
    if (oppContactMatch && method === 'POST') {
      const body = await readJsonBody<{ full_name?: string; job_title?: string; email?: string; linkedin_url?: string }>(req);
      const oppRow = (
        await pool.query<{ brand_id: string }>('SELECT brand_id FROM opportunities WHERE id = $1 AND workspace_id = $2', [
          oppContactMatch[1],
          wsId,
        ])
      ).rows[0];
      if (!oppRow) throw new HttpError(404, '商机不存在');

      const email = String(body.email || '').trim().toLowerCase();
      const jobTitle = String(body.job_title || '').trim();
      const mappedRole = mapTitleToSeniority(jobTitle);
      const deliverability = email ? await verifyEmailDeliverability(pool, wsId, email) : body.linkedin_url ? 'LINKEDIN_ONLY' : 'UNCHECKED';
      const contactId = await upsertContact(pool, wsId, oppRow.brand_id, {
        fullName: String(body.full_name || 'Decision Maker').trim(),
        jobTitle,
        seniorityRole: mappedRole === 'OTHER_IRRELEVANT' ? 'OPS_SUPPLY_CHAIN' : mappedRole,
        email,
        deliverability,
        linkedinUrl: String(body.linkedin_url || '').trim(),
        sourceProvider: 'MANUAL_ENTRY',
      });
      await recalculateBrandOpportunity(pool, wsId, oppRow.brand_id);
      await generateOpportunityPitch(pool, wsId, oppContactMatch[1], { contactId });
      json(res, 201, { id: contactId, deliverability });
      return true;
    }

    const oppVerifyContactsMatch = route.match(/^\/opportunities\/([0-9a-f-]+)\/verify-contacts$/i);
    if (oppVerifyContactsMatch && method === 'POST') {
      const oppRow = (
        await pool.query<{ brand_id: string }>('SELECT brand_id FROM opportunities WHERE id = $1 AND workspace_id = $2', [
          oppVerifyContactsMatch[1],
          wsId,
        ])
      ).rows[0];
      if (!oppRow) throw new HttpError(404, '商机不存在');

      const report = await verifyOpportunityContacts(pool, wsId, oppRow.brand_id);
      await recalculateBrandOpportunity(pool, wsId, oppRow.brand_id);
      json(res, 200, report);
      return true;
    }

    // Reject a misattributed / departed contact (persists `rejected_by_user = TRUE` so syncs never resurrect it)
    const contactRejectMatch = route.match(/^\/contacts\/([0-9a-f-]+)\/reject$/i);
    if (contactRejectMatch && method === 'POST') {
      const contactId = contactRejectMatch[1];
      const body = await readJsonBody<{ reason?: string }>(req);
      const cRow = (
        await pool.query<{ id: string; brand_id: string }>(
          `UPDATE contacts
           SET rejected_by_user = TRUE,
               verification_notes = CASE WHEN $3 <> '' THEN $3 ELSE '人工标记为错误/无关联系人' END
           WHERE id = $1 AND workspace_id = $2
           RETURNING id, brand_id`,
          [contactId, wsId, String(body.reason || '').trim().slice(0, 180)],
        )
      ).rows[0];
      if (!cRow) throw new HttpError(404, '联系人不存在');
      const score = await recalculateBrandOpportunity(pool, wsId, cRow.brand_id);
      json(res, 200, { ok: true, totalScore: score?.totalScore ?? 0, status: score?.targetStatus || 'WATCHLIST' });
      return true;
    }

    // Manually correct & lock a brand's official domain (prevents automated audit from clearing it)
    const oppDomainMatch = route.match(/^\/opportunities\/([0-9a-f-]+)\/domain$/i);
    if (oppDomainMatch && method === 'PATCH') {
      const oppId = oppDomainMatch[1];
      const body = await readJsonBody<{ domain?: string }>(req);
      const cleanDom = normalizeDomain(body.domain || '');
      if (!cleanDom) throw new HttpError(422, '请输入有效的品牌官网域名（例如 brand.com）');

      const oppRow = (
        await pool.query<{ brand_id: string }>('SELECT brand_id FROM opportunities WHERE id = $1 AND workspace_id = $2', [
          oppId,
          wsId,
        ])
      ).rows[0];
      if (!oppRow) throw new HttpError(404, '商机不存在');

      const conflict = await pool.query<{ id: string; canonical_name: string }>(
        'SELECT id, canonical_name FROM brands WHERE workspace_id = $1 AND normalized_domain = $2 AND id <> $3 LIMIT 1',
        [wsId, cleanDom, oppRow.brand_id],
      );
      if (conflict.rows.length > 0) {
        throw new HttpError(409, `域名 ${cleanDom} 已被品牌「${conflict.rows[0].canonical_name}」占用，请使用合并功能`);
      }

      await pool.query(
        `UPDATE brands
         SET normalized_domain = $2,
             website = $3,
             metadata = COALESCE(metadata, '{}'::jsonb) || $4::jsonb,
             updated_at = NOW()
         WHERE id = $1 AND workspace_id = $5`,
        [
          oppRow.brand_id,
          cleanDom,
          `https://${cleanDom}`,
          JSON.stringify({
            domain_locked: true,
            website_verified: true,
            website_verification_reason: 'LOCKED_BY_USER',
          }),
          wsId,
        ],
      );
      const score = await recalculateBrandOpportunity(pool, wsId, oppRow.brand_id);
      json(res, 200, { ok: true, domain: cleanDom, website: `https://${cleanDom}`, totalScore: score?.totalScore ?? 0 });
      return true;
    }

    const oppMergeMatch = route.match(/^\/opportunities\/([0-9a-f-]+)\/merge$/i);
    if (oppMergeMatch && method === 'POST') {
      const body = await readJsonBody<{ source_brand_id?: string }>(req);
      const targetOpp = (
        await pool.query<{ brand_id: string }>('SELECT brand_id FROM opportunities WHERE id = $1 AND workspace_id = $2', [
          oppMergeMatch[1],
          wsId,
        ])
      ).rows[0];
      if (!targetOpp || !body.source_brand_id || targetOpp.brand_id === body.source_brand_id) {
        throw new HttpError(422, '无效的合并目标品牌');
      }
      const srcId = body.source_brand_id.toLowerCase();
      const dstId = targetOpp.brand_id;

      await withTransaction(pool, async (client) => {
        const ids = [wsId, srcId, dstId];
        const locked = await client.query<{
          id: string;
          canonical_name: string;
          aliases: string[];
          discovery_sources: string[];
          product_categories: string[];
          metadata: Record<string, unknown>;
          normalized_domain: string | null;
          website: string;
          linkedin_url: string;
          amazon_store_url: string;
        }>(
          `SELECT id, canonical_name, aliases, discovery_sources, product_categories, metadata,
                  normalized_domain, website, linkedin_url, amazon_store_url
           FROM brands WHERE workspace_id = $1 AND id IN ($2,$3) ORDER BY id FOR UPDATE`, ids,
        );
        const srcBrand = locked.rows.find(b => b.id !== dstId);
        if (locked.rowCount !== 2 || !srcBrand) throw new HttpError(409, '品牌已合并或不存在');

        const stages = ['LOST','SENT','FOLLOW_UP_DUE','REPLIED','MEETING','SAMPLE','QUOTATION','WON'];
        const opps = await client.query<{ id: string; brand_id: string; status: string }>(
          'SELECT id, brand_id, status FROM opportunities WHERE workspace_id = $1 AND brand_id IN ($2,$3) ORDER BY id FOR UPDATE', ids,
        );
        const source = opps.rows.find(o => o.brand_id !== dstId);
        const target = opps.rows.find(o => o.brand_id === dstId);
        if (!target || target.id !== oppMergeMatch[1].toLowerCase()) throw new HttpError(409, '目标商机已变更');

        await client.query('UPDATE customs_shipments SET brand_id = $3 WHERE workspace_id = $1 AND brand_id = $2', [wsId, srcId, dstId]);
        await client.query('UPDATE source_candidates SET brand_id = $3 WHERE workspace_id = $1 AND brand_id = $2', ids);
        await client.query('UPDATE commercial_signals SET brand_id = $3 WHERE workspace_id = $1 AND brand_id = $2', [wsId, srcId, dstId]);

        // Repoint dependent records before deleting duplicates (both FKs use SET NULL).
        await client.query(
          `UPDATE commercial_signals sig SET sku_id = d.id FROM brand_skus s JOIN brand_skus d
             ON d.channel = s.channel AND d.external_sku_id = s.external_sku_id
           WHERE s.workspace_id = $1 AND d.workspace_id = $1 AND s.brand_id = $2 AND d.brand_id = $3
             AND sig.sku_id = s.id`, ids,
        );
        await client.query(
          `DELETE FROM brand_skus s USING brand_skus d
           WHERE s.workspace_id = $1 AND d.workspace_id = $1 AND s.brand_id = $2 AND d.brand_id = $3
             AND d.channel = s.channel AND d.external_sku_id = s.external_sku_id`, ids,
        );
        await client.query('UPDATE brand_skus SET brand_id = $3 WHERE workspace_id = $1 AND brand_id = $2', ids);

        const duplicates = await client.query<{ old_id: string; kept_id: string }>(
          `SELECT DISTINCT ON (s.id) s.id AS old_id, d.id AS kept_id
           FROM contacts s JOIN contacts d ON d.workspace_id = s.workspace_id AND d.brand_id = $3
           WHERE s.workspace_id = $1 AND s.brand_id = $2 AND (
             (s.email <> '' AND d.email = s.email) OR (s.linkedin_url <> '' AND d.linkedin_url = s.linkedin_url)
             OR (s.email = '' AND s.linkedin_url = '' AND d.email = '' AND d.linkedin_url = ''
                 AND LOWER(TRIM(d.full_name)) = LOWER(TRIM(s.full_name))))
           ORDER BY s.id, (s.email <> '' AND d.email = s.email) DESC, d.id`, ids,
        );
        for (const { old_id, kept_id } of duplicates.rows) {
          await client.query(
            `UPDATE outreach_messages m SET contact_id = $2,
               recipient_email = CASE WHEN m.sent_at IS NOT NULL AND m.recipient_email = '' THEN c.email ELSE m.recipient_email END
             FROM contacts c WHERE c.id = $1 AND m.contact_id = c.id`, [old_id, kept_id],
          );
          await client.query('DELETE FROM contacts WHERE id = $1', [old_id]);
        }
        await client.query('UPDATE contacts SET brand_id = $3 WHERE workspace_id = $1 AND brand_id = $2', ids);

        // Keep the strongest observation per market/category, including evidence from both rows.
        await client.query(
          `UPDATE brand_market_rankings d SET
             channel_sources = ARRAY(SELECT DISTINCT unnest(d.channel_sources || s.channel_sources)),
             evidence_urls = ARRAY(SELECT DISTINCT unnest(d.evidence_urls || s.evidence_urls))
           FROM brand_market_rankings s WHERE s.workspace_id = $1 AND d.workspace_id = $1
             AND s.brand_id IN ($2,$3) AND d.brand_id IN ($2,$3) AND s.brand_id <> d.brand_id
             AND d.country_code = s.country_code AND d.category = s.category`, ids,
        );
        await client.query(
          `DELETE FROM brand_market_rankings s USING brand_market_rankings d
           WHERE s.workspace_id = $1 AND d.workspace_id = $1 AND s.brand_id IN ($2,$3) AND d.brand_id IN ($2,$3)
             AND s.brand_id <> d.brand_id AND d.country_code = s.country_code AND d.category = s.category
             AND (s.raw_rank, s.challenger_rank, s.brand_id = $2) > (d.raw_rank, d.challenger_rank, d.brand_id = $2)`, ids,
        );
        await client.query('UPDATE brand_market_rankings SET brand_id = $3 WHERE workspace_id = $1 AND brand_id = $2', ids);

        if (source) {
          const advance = stages.indexOf(source.status) > stages.indexOf(target.status);
          await client.query(
            `UPDATE opportunities d SET status = CASE WHEN $3 THEN s.status ELSE d.status END,
               assigned_to = COALESCE(NULLIF(d.assigned_to,''), s.assigned_to),
               next_followup_at = CASE WHEN $3 THEN s.next_followup_at ELSE d.next_followup_at END
             FROM opportunities s WHERE s.id = $1 AND d.id = $2`, [source.id, target.id, advance],
          );
          await client.query('UPDATE outreach_messages SET opportunity_id = $2 WHERE opportunity_id = $1', [source.id, target.id]);
        }
        await client.query('DELETE FROM brands WHERE id = $1 AND workspace_id = $2', [srcId, wsId]);

        // The source domain must be released before the unique index permits inheritance.
        await client.query(
          `UPDATE brands SET
             aliases = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(aliases || $3::text[]) AS x WHERE x <> '')),
             discovery_sources = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(discovery_sources || $4::text[]) AS x WHERE x <> '')),
             product_categories = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(product_categories || $5::text[]) AS x WHERE x <> '')),
             normalized_domain = COALESCE(NULLIF(normalized_domain, ''), $10),
             website = COALESCE(NULLIF(website, ''), $6, ''),
             linkedin_url = COALESCE(NULLIF(linkedin_url, ''), $7, ''),
             amazon_store_url = COALESCE(NULLIF(amazon_store_url, ''), $8, ''),
             metadata = COALESCE($9::jsonb, '{}'::jsonb) || COALESCE(metadata, '{}'::jsonb),
             updated_at = NOW()
           WHERE id = $1 AND workspace_id = $2`,
          [
            dstId,
            wsId,
            [srcBrand.canonical_name, ...(srcBrand.aliases || [])],
            srcBrand.discovery_sources || [],
            srcBrand.product_categories || [],
            srcBrand.website || '',
            srcBrand.linkedin_url || '',
            srcBrand.amazon_store_url || '',
            JSON.stringify(srcBrand.metadata || {}),
            srcBrand.normalized_domain,
          ],
        );
        await recalculateBrandOpportunity(client, wsId, dstId);
      });

      // Derived refreshes run after commit: an external model failure must not prompt a second merge.
      const refresh = await Promise.allSettled([
        generateOpportunityPitch(pool, wsId, oppMergeMatch[1]),
        recomputeConnectorAttributionStats(pool, wsId),
      ]);
      json(res, 200, { ok: true, refresh_pending: refresh.some(r => r.status === 'rejected') });
      return true;
    }

    // 4. Outreach Dispatch
    const msgDispatchMatch = route.match(/^\/messages\/([0-9a-f-]+)\/dispatch$/i);
    if (msgDispatchMatch && method === 'POST') {
      const body = await readJsonBody<{
        subject?: string;
        body?: string;
        contact_id?: string;
        mode?: 'SMTP' | 'COPY_MARK_SENT' | 'COPY_ONLY';
      }>(req);
      const out = await approveAndDispatchMessage(pool, wsId, msgDispatchMatch[1], actor.displayName || actor.username, {
        userId: actor.userId,
        subject: body.subject,
        body: body.body,
        contactId: body.contact_id,
        mode: body.mode,
      });
      json(res, 200, out);
      return true;
    }

    // 5. Source Hub & Connectors
    if (route === '/sources' && method === 'GET') {
      const [connectorsRes, aisaKey, runsRes, wsRes] = await Promise.all([
        pool.query(
          `SELECT id, connector_type, display_name, layer, cost_tier, enabled, schedule_minutes,
                  config, stats, last_sync_at, last_status, last_error,
                  (credentials_enc <> '') AS has_saved_credentials
           FROM source_connectors WHERE workspace_id = $1
           ORDER BY layer ASC, connector_type ASC`,
          [wsId],
        ),
        getAisaApiKey(pool, wsId),
        pool.query(
          `SELECT * FROM source_sync_runs WHERE workspace_id = $1 ORDER BY started_at DESC LIMIT 25`,
          [wsId],
        ),
        pool.query<{ monthly_api_budget_usd: string; spent_this_month_usd: string }>(
          'SELECT monthly_api_budget_usd, spent_this_month_usd FROM workspaces WHERE id = $1',
          [wsId],
        ),
      ]);
      const connectors = connectorsRes.rows;
      const runs = runsRes.rows;
      const ws = wsRes.rows[0];

      const aisaWallet = await getAisaAccountStatus(aisaKey, url.searchParams.get('refresh_wallet') === 'true');
      const aisaSupportedTypes = new Set([
        'DATAFORSEO_AMAZON',
        'FULLENRICH_WATERFALL',
        'ICYPEAS_EMAIL_FINDER',
        'BOUNCEBAN_CATCHALL_VERIFIER',
        'APOLLO_PEOPLE_WATERFALL',
        'PROSPEO_EMAIL_FINDER',
        'HUNTER_DOMAIN_FINDER',
        'MILLIONVERIFIER_VALIDATOR',
        'CUSTOMS_BOL_ENGINE',
      ]);
      const envMap: Record<string, boolean> = {};

      json(
        res,
        200,
        {
          connectors: connectors.map((c) => {
            const isAisaChannel = aisaSupportedTypes.has(c.connector_type);
            const viaAisa = isAisaChannel && (c.connector_type === 'DATAFORSEO_AMAZON' ? aisaWallet.ok : aisaWallet.mcpOk);
            const hasNonAisaKey = !isAisaChannel && Boolean(c.has_saved_credentials || envMap[c.connector_type]);
            return {
              ...c,
              via_aisa: viaAisa,
              has_official_key: hasNonAisaKey,
              env_ready: c.cost_tier === 'FREE' || c.cost_tier === 'HYBRID' || viaAisa || hasNonAisaKey,
            };
          }),
          runs,
          budget: {
            monthly_limit_usd: Number(ws?.monthly_api_budget_usd || 150),
            spent_this_month_usd: Number(ws?.spent_this_month_usd || 0),
          },
          aisa_wallet: {
            configured: aisaWallet.configured,
            ok: aisaWallet.ok,
            mcp_ok: aisaWallet.mcpOk,
            key_prefix: aisaWallet.keyPrefix,
            available_usd: aisaWallet.availableUsd,
            used_today_usd: aisaWallet.usedTodayUsd,
            used_30d_usd: aisaWallet.used30dUsd,
            low_balance: aisaWallet.lowBalance,
            error: aisaWallet.error || '',
          },
        },
        {},
        req,
      );
      return true;
    }

    if (route === '/markets' && method === 'GET') {
      const [wsRes, rankStatsRes, brandStatsRes] = await Promise.all([
        pool.query<{ supported_markets: string[] }>('SELECT supported_markets FROM workspaces WHERE id = $1', [wsId]),
        pool.query<{ country_code: string; ranked_count: string }>(
          `SELECT UPPER(country_code) AS country_code, count(DISTINCT brand_id)::text AS ranked_count
           FROM brand_market_rankings WHERE workspace_id = $1 GROUP BY UPPER(country_code)`,
          [wsId],
        ),
        pool.query<{ country_code: string; brand_count: string }>(
          `SELECT UPPER(COALESCE(b.hq_country, 'US')) AS country_code, count(*)::text AS brand_count
           FROM opportunities o JOIN brands b ON b.id = o.brand_id
           WHERE o.workspace_id = $1 AND o.status <> 'DISQUALIFIED'
           GROUP BY UPPER(COALESCE(b.hq_country, 'US'))`,
          [wsId],
        ),
      ]);
      const ws = wsRes.rows[0];
      const rankMap = new Map(rankStatsRes.rows.map((r) => [r.country_code, Number(r.ranked_count)]));
      const brandMap = new Map(brandStatsRes.rows.map((r) => [r.country_code, Number(r.brand_count)]));

      json(
        res,
        200,
        {
          supported_markets: ws?.supported_markets || ['US', 'CA'],
          markets: getAllCountryMarkets().map((m) => ({
            code: m.code,
            flag: m.flag,
            name_zh: m.nameZh,
            name_en: m.nameEn,
            region: m.region,
            region_label_zh: m.regionLabelZh,
            currency: m.currency,
            language_code: m.languageCode,
            language_name_zh: m.languageNameZh,
            has_amazon: Boolean(m.amazonDomain),
            amazon_domain: m.amazonDomain,
            pod_keywords: m.podKeywords,
            local_retail_domains: m.localRetailDomains,
            compliance_hook: m.complianceAndClimateHook,
            ranked_brands: rankMap.get(m.code) || 0,
            total_brands: brandMap.get(m.code) || 0,
          })),
        },
        {},
        req,
      );
      return true;
    }

    if (route === '/workspace/markets' && method === 'PATCH') {
      assertOwnerRole(actor);
      const body = await readJsonBody<{ supported_markets?: string[]; recalibrate?: boolean }>(req);
      const validMarkets = getMarketsByCodes(Array.isArray(body.supported_markets) ? body.supported_markets : []).map((m) => m.code);
      if (validMarkets.length === 0) throw new HttpError(422, '请至少选择一个有效的目标国家/市场');

      await pool.query('UPDATE workspaces SET supported_markets = $2, updated_at = NOW() WHERE id = $1', [wsId, validMarkets]);
      await pool.query('UPDATE factory_profiles SET supported_markets = $2, updated_at = NOW() WHERE workspace_id = $1', [wsId, validMarkets]);
      clearScoringMetaCache(wsId);
      await pool.query(
        `UPDATE source_connectors
         SET config = jsonb_set(COALESCE(config, '{}'::jsonb), '{target_countries}', $2::jsonb), updated_at = NOW()
         WHERE workspace_id = $1 AND connector_type = 'GLOBAL_COUNTRY_POD_RANKINGS'`,
        [wsId, JSON.stringify(validMarkets)],
      );

      let recalculated = 0;
      if (body.recalibrate !== false) {
        const activeBrands = await pool.query<{ id: string }>(
          `SELECT id FROM brands WHERE workspace_id = $1 AND icp_segment NOT IN ('EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'REJECTED')`,
          [wsId],
        );
        for (const b of activeBrands.rows) {
          await recalculateBrandOpportunity(pool, wsId, b.id);
          recalculated++;
        }
      }

      json(res, 200, { ok: true, supported_markets: validMarkets, recalculated });
      return true;
    }

    if (route === '/workspace/budget' && method === 'PATCH') {
      assertOwnerRole(actor);
      const body = await readJsonBody<{ monthly_api_budget_usd?: number }>(req);
      const b = Math.max(0, Math.min(5000, Number(body.monthly_api_budget_usd) || 0));
      await pool.query('UPDATE workspaces SET monthly_api_budget_usd = $2, updated_at = NOW() WHERE id = $1', [wsId, b]);
      json(res, 200, { ok: true, monthly_api_budget_usd: b });
      return true;
    }

    const srcPatchMatch = route.match(/^\/sources\/([A-Z0-9_]+)$/i);
    if (srcPatchMatch && method === 'PATCH') {
      const connectorType = srcPatchMatch[1].toUpperCase();
      const body = await readJsonBody<{
        enabled?: boolean;
        schedule_minutes?: number;
        credentials?: Record<string, string>;
        monthly_api_budget_usd?: number;
      }>(req);

      if (body.monthly_api_budget_usd !== undefined || (body.credentials && Object.keys(body.credentials).length > 0)) {
        assertOwnerRole(actor);
      }

      if (connectorType === 'DATAFORSEO_AMAZON' && body.credentials) {
        const { api_key, apiKey, aisa_api_key, aisaApiKey, base_url, baseUrl } = body.credentials;
        const key = (api_key || apiKey || aisa_api_key || aisaApiKey || '').trim().replace(/^Bearer\s+/i, '');
        if (!key || /\s|…|\.\.\./.test(key)) throw new HttpError(422, '请输入完整的 AIsa Key，不要粘贴脱敏值');
        const wallet = await getAisaAccountStatus(key, true);
        if (!wallet.ok) throw new HttpError(422, `${wallet.error}，原配置未变更`);
        body.credentials = { api_key: key, base_url: base_url || baseUrl || '' };
      }

      if (body.monthly_api_budget_usd !== undefined) {
        const b = Math.max(0, Math.min(5000, Number(body.monthly_api_budget_usd) || 0));
        await pool.query('UPDATE workspaces SET monthly_api_budget_usd = $2 WHERE id = $1', [wsId, b]);
      }

      const fields: string[] = ['updated_at = NOW()'];
      const vals: unknown[] = [wsId, connectorType];
      if (typeof body.enabled === 'boolean') {
        vals.push(body.enabled);
        fields.push(`enabled = $${vals.length}`);
      }
      if (body.schedule_minutes !== undefined) {
        vals.push(Math.max(15, Math.min(43200, Number(body.schedule_minutes) || 1440)));
        fields.push(`schedule_minutes = $${vals.length}`);
      }
      if (body.credentials && Object.keys(body.credentials).length > 0) {
        vals.push(sealSecret(JSON.stringify(body.credentials)));
        fields.push(`credentials_enc = $${vals.length}`);
      }

      const changed = await pool.query(`UPDATE source_connectors SET ${fields.join(', ')} WHERE workspace_id = $1 AND connector_type = $2`, vals);
      if (!changed.rowCount) throw new HttpError(404, '未找到要更新的数据源');
      if (connectorType === 'DATAFORSEO_AMAZON') {
        await syncSearchRuntimeFromWorkspace(pool, wsId);
      }
      json(res, 200, { ok: true });
      return true;
    }

    const srcSyncMatch = route.match(/^\/sources\/([A-Z0-9_]+)\/sync$/i);
    if (srcSyncMatch && method === 'POST') {
      const connectorType = srcSyncMatch[1].toUpperCase();
      const body = await readJsonBody<{
        countries?: string[];
        rank_min?: number;
        rank_max?: number;
        strict_raw_band?: boolean;
        max_brands_per_country?: number;
      }>(req);
      const syncOptions =
        connectorType === 'GLOBAL_COUNTRY_POD_RANKINGS'
          ? {
              countries: Array.isArray(body.countries) ? body.countries : undefined,
              rankMin: body.rank_min !== undefined ? Number(body.rank_min) : undefined,
              rankMax: body.rank_max !== undefined ? Number(body.rank_max) : undefined,
              strictRawBand: typeof body.strict_raw_band === 'boolean' ? body.strict_raw_band : undefined,
              maxBrandsPerCountry: body.max_brands_per_country !== undefined ? Number(body.max_brands_per_country) : undefined,
            }
          : undefined;
      if (url.searchParams.get('async') === 'true') {
        const started = await startConnectorSyncAsync(pool, wsId, connectorType, 'MANUAL', syncOptions);
        json(res, 202, started);
        return true;
      }
      const result = await runConnectorSync(pool, wsId, connectorType, 'MANUAL', undefined, syncOptions);
      json(res, 200, result);
      return true;
    }

    if (route === '/customs/peer-hunt' && method === 'POST') {
      const body = await readJsonBody<{
        peer_factory_name?: string;
        importer_country?: string;
        max_buyers?: number;
      }>(req);
      const peerName = String(body.peer_factory_name || '').trim();
      if (peerName.length < 3) {
        throw new HttpError(400, '请输入至少 3 个字符的同行中国工厂英文名');
      }

      const runRow = (
        await pool.query<{ id: string }>(
          `INSERT INTO source_sync_runs (workspace_id, connector_type, trigger_mode, status)
           VALUES ($1, 'CUSTOMS_BOL_ENGINE', 'MANUAL', 'RUNNING') RETURNING id`,
          [wsId],
        )
      ).rows[0];

      try {
        const hunt = await huntPeerFactoryBuyers(pool, wsId, peerName, {
          importerCountry: body.importer_country,
          maxBuyers: body.max_buyers,
        });
        await pool.query(
          `UPDATE source_sync_runs
           SET status = 'SUCCEEDED', finished_at = NOW(), metrics = $2::jsonb, error_message = $3
           WHERE id = $1`,
          [
            runRow.id,
            JSON.stringify({
              peer_factory: hunt.peerFactory,
              discovered: hunt.discoveredImporters,
              qualified: hunt.qualifiedBuyers,
              excluded_giants: hunt.excludedGiants,
              contacts_enriched: hunt.contactsEnriched,
            }),
            hunt.errors.join('; '),
          ],
        );
        await recomputeConnectorAttributionStats(pool, wsId);
        json(res, 200, hunt);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await pool.query(
          `UPDATE source_sync_runs SET status = 'FAILED', finished_at = NOW(), error_message = $2 WHERE id = $1`,
          [runRow.id, msg],
        );
        throw new HttpError(400, msg);
      }
      return true;
    }

    // 6. Factory Twin, Solution Cards, Mailboxes & Analytics
    if (route === '/factory' && method === 'GET') {
      const [profileRes, cardsRes] = await Promise.all([
        pool.query('SELECT * FROM factory_profiles WHERE workspace_id = $1', [wsId]),
        pool.query('SELECT * FROM factory_solution_cards WHERE workspace_id = $1 ORDER BY created_at ASC', [wsId]),
      ]);
      json(
        res,
        200,
        {
          profile: profileRes.rows[0],
          solution_cards: cardsRes.rows,
          supported_categories: SUPPORTED_CATEGORIES,
          category_labels: CATEGORY_LABELS,
        },
        {},
        req,
      );
      return true;
    }

    if (route === '/factory' && method === 'PUT') {
      assertOwnerRole(actor);
      const body = await readJsonBody<{
        factory_name?: string;
        website?: string;
        monthly_capacity_units?: number;
        supported_markets?: string[];
        prohibited_markets?: string[];
        supported_categories?: string[];
        certifications?: unknown[];
        core_advantages?: string;
      }>(req);
      await pool.query(
        `UPDATE factory_profiles SET
          factory_name = COALESCE(NULLIF($2,''), factory_name),
          website = COALESCE(NULLIF($3,''), website),
          monthly_capacity_units = COALESCE($4, monthly_capacity_units),
          supported_markets = COALESCE($5, supported_markets),
          prohibited_markets = COALESCE($6, prohibited_markets),
          supported_categories = COALESCE($7, supported_categories),
          certifications = COALESCE($8::jsonb, certifications),
          core_advantages = COALESCE($9, core_advantages),
          updated_at = NOW()
         WHERE workspace_id = $1`,
        [
          wsId,
          body.factory_name || '',
          body.website || '',
          body.monthly_capacity_units ?? null,
          body.supported_markets || null,
          body.prohibited_markets || null,
          body.supported_categories || null,
          body.certifications ? JSON.stringify(body.certifications) : null,
          body.core_advantages ?? null,
        ],
      );
      if (Array.isArray(body.supported_markets) && body.supported_markets.length > 0) {
        const validMarkets = getMarketsByCodes(body.supported_markets).map((m) => m.code);
        if (validMarkets.length > 0) {
          await pool.query('UPDATE workspaces SET supported_markets = $2, updated_at = NOW() WHERE id = $1', [wsId, validMarkets]);
        }
      }
      clearScoringMetaCache(wsId);
      json(res, 200, { ok: true });
      return true;
    }

    if (route === '/solution-cards' && method === 'POST') {
      assertOwnerRole(actor);
      const body = await readJsonBody<{
        code?: string;
        title?: string;
        english_pitch_hook?: string;
        target_categories?: string[];
        target_signal_types?: string[];
        target_icp_segments?: string[];
        moq_quantity?: number;
        moq_unit?: string;
        lead_time_days?: string;
      }>(req);
      if (!body.title || !body.english_pitch_hook) throw new HttpError(422, '方案卡名称与英文卖点必填');
      const code = (body.code || `SOL_${Date.now()}`).toUpperCase().replace(/[^A-Z0-9_]/g, '_');
      const ins = await pool.query(
        `INSERT INTO factory_solution_cards (
          workspace_id, code, title, english_pitch_hook, target_categories,
          target_signal_types, target_icp_segments, moq_quantity, moq_unit, lead_time_days
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [
          wsId,
          code,
          body.title.trim(),
          body.english_pitch_hook.trim(),
          body.target_categories || ['LAUNDRY_PODS'],
          body.target_signal_types || [],
          body.target_icp_segments || ['A1_NATIVE', 'A2_ADJACENT'],
          Number(body.moq_quantity) || 20000,
          body.moq_unit || 'pods',
          body.lead_time_days || '25-30 days',
        ],
      );
      clearScoringMetaCache(wsId);
      json(res, 201, ins.rows[0]);
      return true;
    }

    const cardDelMatch = route.match(/^\/solution-cards\/([0-9a-f-]+)$/i);
    if (cardDelMatch && method === 'DELETE') {
      assertOwnerRole(actor);
      await pool.query('DELETE FROM factory_solution_cards WHERE id = $1 AND workspace_id = $2', [cardDelMatch[1], wsId]);
      clearScoringMetaCache(wsId);
      json(res, 200, { ok: true });
      return true;
    }

    if (route === '/mailboxes' && method === 'GET') {
      const rows = (
        await pool.query(
          `SELECT id, user_id, sender_name, sender_email, smtp_host, smtp_port, smtp_secure, smtp_user,
                  imap_host, imap_port, imap_secure, COALESCE(daily_send_limit, 40) AS daily_send_limit,
                  enabled, last_checked_at, last_status
           FROM mail_accounts WHERE workspace_id = $1 AND user_id = $2 ORDER BY updated_at DESC`,
          [wsId, actor.userId],
        )
      ).rows;
      json(res, 200, { items: rows });
      return true;
    }

    if (route === '/mailboxes' && method === 'POST') {
      const body = await readJsonBody<{
        sender_name?: string;
        sender_email?: string;
        smtp_host?: string;
        smtp_port?: number;
        smtp_secure?: boolean;
        smtp_user?: string;
        smtp_pass?: string;
        imap_host?: string;
        imap_port?: number;
        imap_secure?: boolean;
        daily_send_limit?: number;
      }>(req);
      if (!body.sender_email || !body.smtp_host || !body.smtp_user) throw new HttpError(422, '发件邮箱、SMTP 服务器与账号必填');
      const result = await saveAndVerifyMailbox(pool, wsId, actor.userId, {
        sender_name: body.sender_name || actor.displayName || 'LANCCO Sales',
        sender_email: body.sender_email,
        smtp_host: body.smtp_host,
        smtp_port: Number(body.smtp_port) || 465,
        smtp_secure: body.smtp_secure !== false,
        smtp_user: body.smtp_user,
        smtp_pass: body.smtp_pass,
        imap_host: body.imap_host,
        imap_port: Number(body.imap_port) || 993,
        imap_secure: body.imap_secure !== false,
        daily_send_limit: body.daily_send_limit !== undefined ? Number(body.daily_send_limit) : 40,
      });
      json(res, 200, result);
      return true;
    }

    if (route === '/mailboxes/poll' && method === 'POST') {
      const result = await pollImapRepliesAndBounces(pool, wsId, actor.userId);
      json(res, 200, result);
      return true;
    }

    if (route === '/analytics' && method === 'GET') {
      const forceRecompute = url.searchParams.get('refresh') === 'true';
      const lastAt = analyticsRecomputeAt.get(wsId) || 0;
      if (forceRecompute || Date.now() - lastAt > 30_000) {
        await recomputeConnectorAttributionStats(pool, wsId);
        analyticsRecomputeAt.set(wsId, Date.now());
      }

      const [funnelRes, brandSegRes, sourceAttrRes, suppressionsRes] = await Promise.all([
        pool.query(
          `SELECT
            count(*) FILTER (WHERE status <> 'DISQUALIFIED')::int AS total_active,
            count(*) FILTER (WHERE status = 'READY_FOR_BATTLE')::int AS ready_for_battle,
            count(*) FILTER (WHERE status = 'HIGH_FIT_NEEDS_CONTACT')::int AS needs_contact,
            count(*) FILTER (WHERE status IN ('SENT','FOLLOW_UP_DUE','REPLIED','MEETING','SAMPLE','QUOTATION','WON'))::int AS contacted,
            count(*) FILTER (WHERE status IN ('REPLIED','MEETING','SAMPLE','QUOTATION','WON'))::int AS replied,
            count(*) FILTER (WHERE status IN ('SAMPLE','QUOTATION','WON'))::int AS sampled,
            count(*) FILTER (WHERE status = 'WON')::int AS won,
            count(*) FILTER (WHERE status = 'DISQUALIFIED')::int AS disqualified
           FROM opportunities WHERE workspace_id = $1`,
          [wsId],
        ),
        pool.query<{ excluded_giants: number; self_manufacturers: number }>(
          `SELECT
            count(*) FILTER (WHERE icp_segment = 'EXCLUDED_GIANT')::int AS excluded_giants,
            count(*) FILTER (WHERE icp_segment = 'SELF_MANUFACTURER')::int AS self_manufacturers
           FROM brands WHERE workspace_id = $1`,
          [wsId],
        ),
        pool.query(
          'SELECT connector_type, display_name, cost_tier, stats FROM source_connectors WHERE workspace_id = $1 ORDER BY (stats->>\'qualified_opps\')::int DESC',
          [wsId],
        ),
        pool.query('SELECT * FROM suppression_list WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT 50', [wsId]),
      ]);

      const funnel = funnelRes.rows[0];
      const segCounts = brandSegRes.rows[0];

      json(
        res,
        200,
        {
          funnel: {
            ...funnel,
            excluded_giants: segCounts?.excluded_giants ?? 0,
            self_manufacturers: segCounts?.self_manufacturers ?? 0,
          },
          sourceAttribution: sourceAttrRes.rows,
          suppressions: suppressionsRes.rows,
        },
        {},
        req,
      );
      return true;
    }

    throw new HttpError(404, `接口不存在: ${method} ${route}`);
  } catch (err) {
    if (err instanceof HttpError || err instanceof MailError) {
      json(res, err.status, { error: err.message });
    } else {
      console.error(`[api ${method} ${route}]`, err);
      json(res, 500, { error: err instanceof Error ? err.message : '服务端内部错误' });
    }
    return true;
  }
}

export async function serveStaticWeb(distDir: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  const resolvedDist = path.resolve(distDir);
  const decodedPath = (() => {
    try {
      return decodeURIComponent(url.pathname);
    } catch {
      return url.pathname;
    }
  })();

  let candidatePath = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
  if (decodedPath === '/favicon.ico') {
    const svgFallback = path.join(resolvedDist, 'botein-logo-capital.svg');
    try {
      await fs.access(svgFallback);
      candidatePath = 'botein-logo-capital.svg';
    } catch {
      res.writeHead(204, SECURITY_HEADERS);
      res.end();
      return;
    }
  }

  const candidate = path.resolve(resolvedDist, candidatePath);
  let filePath =
    candidate === resolvedDist || candidate.startsWith(resolvedDist + path.sep)
      ? candidate
      : path.join(resolvedDist, 'index.html');

  let stat;
  try {
    stat = await fs.stat(filePath);
    if (stat.isDirectory()) {
      filePath = path.join(filePath, 'index.html');
      stat = await fs.stat(filePath);
    }
  } catch {
    filePath = path.join(resolvedDist, 'index.html');
    try {
      stat = await fs.stat(filePath);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8', ...SECURITY_HEADERS });
      res.end('Botein Web build not found. Run `npm run build` or `npm run dev:web`.');
      return;
    }
  }

  let cached = staticAssetCache.get(filePath);
  if (!cached || cached.mtimeMs !== stat.mtimeMs) {
    const raw = await fs.readFile(filePath);
    const ext = path.extname(filePath).toLowerCase();
    const mime =
      ext === '.html' ? 'text/html; charset=utf-8'
      : ext === '.js' ? 'application/javascript; charset=utf-8'
      : ext === '.css' ? 'text/css; charset=utf-8'
      : ext === '.svg' ? 'image/svg+xml'
      : ext === '.png' ? 'image/png'
      : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
      : ext === '.webp' ? 'image/webp'
      : ext === '.ico' ? 'image/x-icon'
      : ext === '.woff2' ? 'font/woff2'
      : ext === '.json' ? 'application/json; charset=utf-8'
      : 'application/octet-stream';
    const isHashedAsset = filePath.startsWith(path.join(resolvedDist, 'assets') + path.sep);
    const cacheControl =
      ext === '.html'
        ? 'no-cache'
        : isHashedAsset
          ? 'public, max-age=31536000, immutable'
          : 'public, max-age=3600';
    const etag = `W/"${createHash('sha1').update(raw).digest('base64url').slice(0, 16)}"`;
    const compressible = COMPRESSIBLE_EXTS.has(ext) && raw.byteLength >= 512;
    cached = {
      mtimeMs: stat.mtimeMs,
      etag,
      mime,
      cacheControl,
      raw,
      br: compressible ? brotliCompressSync(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 6 } }) : null,
      gz: compressible ? gzipSync(raw, { level: 6 }) : null,
    };
    if (staticAssetCache.size > 120) staticAssetCache.clear();
    staticAssetCache.set(filePath, cached);
  }

  if (req.headers['if-none-match'] === cached.etag) {
    res.writeHead(304, {
      ETag: cached.etag,
      'Cache-Control': cached.cacheControl,
      ...SECURITY_HEADERS,
    });
    res.end();
    return;
  }

  const enc = pickEncoding(req);
  const body = enc === 'br' && cached.br ? cached.br : enc === 'gzip' && cached.gz ? cached.gz : cached.raw;
  const encHeaders: Record<string, string> =
    body === cached.br
      ? { 'Content-Encoding': 'br', Vary: 'Accept-Encoding' }
      : body === cached.gz
        ? { 'Content-Encoding': 'gzip', Vary: 'Accept-Encoding' }
        : {};

  res.writeHead(200, {
    'Content-Type': cached.mime,
    'Cache-Control': cached.cacheControl,
    ETag: cached.etag,
    'Content-Length': String(body.byteLength),
    ...SECURITY_HEADERS,
    ...encHeaders,
  });
  res.end(body);
}
