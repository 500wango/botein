import { resolveMx } from 'node:dns/promises';
import type pg from 'pg';
import { getConfig, unsealSecret } from '../config.ts';
import { TtlLruCache, withTimeout } from '../lib/concurrency.ts';
import {
  classifyEmailAddress,
  deriveBrandSearchHint,
  inferCountryFromCcTld,
  type SeniorityRole,
  upsertContact,
} from '../lib/entity-gate.ts';
import {
  aisaApolloPeopleMatch,
  aisaApolloPeopleSearch,
  aisaFindWorkEmail,
  aisaFindymailSearchName,
  aisaFullEnrichWorkEmail,
  aisaGoogleWebSearch,
  aisaHunterDomainSearch,
  aisaMillionVerifierVerify,
  aisaScrubbyVerifyEmail,
  aisaVerifyEmail,
  getAisaApiKey,
  isAisaInBalanceCooldown,
} from '../lib/aisa-gateway.ts';
import { adjudicateLinkedinCandidatesBatch, type LinkedinCandidateInput } from '../lib/precision-judge.ts';
import { auditStoredCompanyLinkedinUrl, evaluateCompanyLinkedinSearchHit } from '../lib/entity-resolver.ts';
import { configureSearchRuntime, extractHtmlMetadata, safePublicFetch, searchSearxng, type SearchProviderRuntimeConfig } from '../lib/ssrf.ts';
import { canSpendBudget, reconcileReservedBudget, recordApiSpend, reserveBudget } from './dataforseo.ts';
import {
  classifyBusinessPhone,
  discoverLegalAndTeamContacts,
  evaluateExecutiveTenureFromHits,
  formatEmailForPattern,
  learnDomainEmailPattern,
  lookupUkCompaniesHouseForBrand,
  probeDomainEmailsViaSmtp,
  type EmailPatternKind,
  type ExecutiveTenureStatus,
} from './contact-enrichment.ts';
import { discoverExternalPrSocialContacts, lookupSecFormDForBrand } from './sec-edgar.ts';

async function getConnectorKey(pool: pg.Pool, workspaceId: string, connectorType: string, envFallback: string): Promise<string> {
  const row = (
    await pool.query<{ credentials_enc: string }>(
      'SELECT credentials_enc FROM source_connectors WHERE workspace_id = $1 AND connector_type = $2',
      [workspaceId, connectorType],
    )
  ).rows[0];
  if (row?.credentials_enc) {
    try {
      const parsed = JSON.parse(unsealSecret(row.credentials_enc)) as Record<string, string>;
      const k = (parsed.api_key || parsed.apiKey || '').trim();
      if (k) return k;
    } catch {
      // ignore malformed secret JSON
    }
  }
  return envFallback.trim();
}

export function isCustomerSupportEmail(email: string): boolean {
  const local = email.split('@')[0]?.toLowerCase() || '';
  return /^(support|help|helpdesk|care|customercare|cs|service|customerservice|returns|orders|billing|noreply|no-reply|info-support|privacy|legal|dmca|recipient)$/.test(local);
}

/**
 * Strictly classify job titles into OEM/ODM buyer seniority roles.
 * Never defaults unknown/empty/unrelated roles (developers, social media, sales reps, doctors) into OPS_SUPPLY_CHAIN.
 */
export function mapTitleToSeniority(title: string): SeniorityRole {
  const t = String(title || '').trim().toLowerCase();
  if (!t) return 'OTHER_IRRELEVANT';
  if (/\b(founder|co-?founder|ceo|chief executive|owner|co-?owner|(?<!vice\s)president|managing partner|executive officer|authorized officer)\b/.test(t)) {
    return 'FOUNDER';
  }
  if (/\b(sourcing|procurement|purchasing|supply manager|vendor manager|global supply)\b/.test(t)) {
    return 'SOURCING';
  }
  if (/\b(buyer|category manager|merchandising|private label|brand manager)\b/.test(t)) {
    return 'BUYER';
  }
  if (/\b(r&d|formulat|product dev|head of product|vp of? product|director of product|innovation|packaging|chemist|regulatory|quality assurance|qa\/qc)\b/.test(t)) {
    return 'PRODUCT_DEV';
  }
  if (/\b(coo|chief operating|operations|supply chain|logistics|manufacturing|fulfillment|inventory|production|plant manager|eos integrator)\b/.test(t)) {
    return 'OPS_SUPPLY_CHAIN';
  }
  if (/\b(wholesale|retail partner|channel sales|head of retail|director of retail|b2b|partnerships|business development)\b/.test(t)) {
    return 'WHOLESALE_CHANNEL';
  }
  if (/\b(e-?commerce|amazon|marketplace)\b/.test(t) && /\b(director|head|vp|vice president|manager|lead)\b/.test(t)) {
    return 'WHOLESALE_CHANNEL';
  }
  if (/\b(cfo|chief financial|general manager|gm\b|managing director|vp\b|vice president|director)\b/.test(t)) {
    if (/\b(marketing|brand|social|content|creative|pr|communications|hr|human resources|people|talent|engineering|software|it|sales)\b/.test(t)) {
      return 'OTHER_IRRELEVANT';
    }
    return 'OPS_SUPPLY_CHAIN';
  }
  return 'OTHER_IRRELEVANT';
}

const mxDomainCache = new TtlLruCache<string, boolean>(2000, 15 * 60_000);

export async function checkDomainHasMx(domain: string): Promise<boolean> {
  const cleanDomain = domain.replace(/^www\./i, '').trim().toLowerCase();
  if (!cleanDomain || !cleanDomain.includes('.')) return false;
  const cached = mxDomainCache.get(cleanDomain);
  if (cached !== undefined) return cached;
  try {
    const mx = await withTimeout(resolveMx(cleanDomain), 4000, 'MX resolve timeout');
    const ok = mx.length > 0;
    mxDomainCache.set(cleanDomain, ok);
    return ok;
  } catch {
    mxDomainCache.set(cleanDomain, false, 60_000);
    return false;
  }
}

/** Generate high-probability US/EU D2C/SMB corporate email permutations for a real named executive, putting any learned domain pattern first. */
export function generateEmailPermutations(
  fullName: string,
  domain: string,
  preferredPattern?: EmailPatternKind | null,
): string[] {
  const cleanDomain = domain.replace(/^www\./i, '').trim().toLowerCase();
  if (!cleanDomain || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(cleanDomain)) return [];
  if (/^(?:gmail|googlemail|yahoo|hotmail|outlook|live|icloud|aol|protonmail|proton|me|msn)\.[a-z.]+$/i.test(cleanDomain)) {
    return [];
  }

  const strippedName = fullName
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\([^)]*\)/g, ' ')
    .replace(/,\s*(jr|sr|ii|iii|phd|md|ceo|coo|cfo|founder|inc|llc)\.?$/i, '')
    .replace(/[^a-zA-Z\s'-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (
    !strippedName ||
    /^(decision maker|business contact|wholesale|storefront|general|admin|founder|supply chain|named corporate)/i.test(strippedName)
  ) {
    return [];
  }

  const tokens = strippedName
    .split(/[\s]+/)
    .map((t) => t.replace(/[^a-zA-Z]/g, '').toLowerCase())
    .filter((t) => t.length >= 1);

  if (tokens.length < 2) return [];
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  if (first.length < 2 || last.length < 2) return [];

  const f = first[0];
  const l = last[0];

  const preferred = preferredPattern ? formatEmailForPattern(fullName, cleanDomain, preferredPattern) : '';
  const candidates = [
    ...(preferred ? [preferred] : []),
    `${first}@${cleanDomain}`,
    `${first}.${last}@${cleanDomain}`,
    `${f}.${last}@${cleanDomain}`,
    `${f}${last}@${cleanDomain}`,
    `${first}${l}@${cleanDomain}`,
    `${last}@${cleanDomain}`,
  ];

  return [...new Set(candidates)].filter((e) => !isCustomerSupportEmail(e));
}

export type DeliverabilityStatus = 'DELIVERABLE' | 'CATCH_ALL' | 'MX_VALID' | 'INVALID' | 'CS_BLOCKED';

/**
 * Safely test generated permutations against MillionVerifier (never guesses on Catch-All domains).
 * Accepts an injectable probe function for deterministic unit tests and an optional learned domain pattern.
 */
export async function inferVerifiedExecutiveEmail(
  fullName: string,
  domain: string,
  options: {
    hasMx: () => Promise<boolean>;
    probeEmail: (email: string) => Promise<DeliverabilityStatus>;
    preferredPattern?: EmailPatternKind | null;
  },
): Promise<{ status: 'DELIVERABLE' | 'CATCH_ALL' | 'NOT_FOUND' | 'NO_MX'; email: string | null; attempts: number }> {
  const candidates = generateEmailPermutations(fullName, domain, options.preferredPattern);
  if (candidates.length === 0) {
    return { status: 'NOT_FOUND', email: null, attempts: 0 };
  }

  const mxOk = await options.hasMx();
  if (!mxOk) {
    return { status: 'NO_MX', email: null, attempts: 0 };
  }

  let attempts = 0;
  for (const candidate of candidates) {
    attempts++;
    const verdict = await options.probeEmail(candidate);
    if (verdict === 'DELIVERABLE') {
      return { status: 'DELIVERABLE', email: candidate, attempts };
    }
    if (verdict === 'CATCH_ALL') {
      // Immediately abort remaining permutations so we do not burn credits or trust catch-all guesses
      return { status: 'CATCH_ALL', email: null, attempts };
    }
  }

  return { status: 'NOT_FOUND', email: null, attempts };
}

async function queryMillionVerifierSingle(
  pool: pg.Pool,
  workspaceId: string,
  mvKey: string,
  email: string,
): Promise<DeliverabilityStatus | null> {
  if (!mvKey || !(await reserveBudget(pool, workspaceId, 'MILLIONVERIFIER_VALIDATOR', 0.004))) return null;
  try {
    const url = `https://api.millionverifier.com/api/v3/?api=${encodeURIComponent(mvKey)}&email=${encodeURIComponent(email)}&timeout=10`;
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) {
      await reconcileReservedBudget(pool, workspaceId, 'MILLIONVERIFIER_VALIDATOR', 0.004, 0);
      return null;
    }
    const data = (await res.json()) as { result?: string };
    const result = String(data.result || '').toLowerCase();
    if (result === 'ok') return 'DELIVERABLE';
    if (result === 'catch_all') return 'CATCH_ALL';
    if (['invalid', 'disposable'].includes(result)) return 'INVALID';
  } catch {
    await reconcileReservedBudget(pool, workspaceId, 'MILLIONVERIFIER_VALIDATOR', 0.004, 0);
  }
  return null;
}

/**
 * Pure parser for BounceBan single-verify JSON payload (`api-waterfall.bounceban.com/v1/verify/single`).
 * Resolves Catch-All / Google Workspace / M365 domains with <2% bounce rate.
 */
export function parseBounceBanVerdict(data: {
  result?: string;
  score?: number;
  is_disposable?: boolean;
  is_accept_all?: boolean;
}): { status: DeliverabilityStatus | null; confidence: number; note: string } {
  if (data.is_disposable) {
    return { status: 'INVALID', confidence: 0, note: 'BounceBan: 一次性临时邮箱' };
  }
  const res = String(data.result || '').toLowerCase();
  const score = Math.max(0, Math.min(100, Math.round(Number(data.score) || 0)));
  if (res === 'deliverable') {
    return {
      status: 'DELIVERABLE',
      confidence: Math.max(90, score || 94),
      note: data.is_accept_all
        ? `BounceBan 破解 Catch-All 实测可直达 (置信 ${score || 94}%)`
        : `BounceBan 实测可直达 (置信 ${score || 95}%)`,
    };
  }
  if (res === 'undeliverable') {
    return { status: 'INVALID', confidence: 0, note: 'BounceBan 实测邮箱不存在' };
  }
  if (res === 'risky') {
    if (score >= 82) {
      return {
        status: 'DELIVERABLE',
        confidence: score,
        note: `BounceBan Catch-All 高置信可直达 (${score}%)`,
      };
    }
    return {
      status: 'CATCH_ALL',
      confidence: Math.max(45, score || 55),
      note: `BounceBan 判定 Catch-All/Risky (${score || 55}%)`,
    };
  }
  return { status: null, confidence: 50, note: 'BounceBan 暂无法确认 (未扣费)' };
}

async function queryBounceBanSingle(
  pool: pg.Pool,
  workspaceId: string,
  bbKey: string,
  email: string,
): Promise<{ status: DeliverabilityStatus | null; confidence: number; note: string } | null> {
  if (!bbKey || !(await reserveBudget(pool, workspaceId, 'BOUNCEBAN_CATCHALL_VERIFIER', 0.004))) return null;
  try {
    const url = `https://api-waterfall.bounceban.com/v1/verify/single?email=${encodeURIComponent(email)}&mode=deepverify&timeout=25`;
    let res = await fetch(url, {
      headers: { Authorization: bbKey },
      signal: AbortSignal.timeout(28_000),
    });

    if (res.status === 408) {
      const pending = (await res.json().catch(() => ({}))) as { id?: string };
      if (pending.id) {
        await new Promise((r) => setTimeout(r, 3000));
        res = await fetch(
          `https://api-waterfall.bounceban.com/v1/verify/single/status?id=${encodeURIComponent(pending.id)}`,
          {
            headers: { Authorization: bbKey },
            signal: AbortSignal.timeout(12_000),
          },
        );
      }
    }

    if (!res.ok) {
      await reconcileReservedBudget(pool, workspaceId, 'BOUNCEBAN_CATCHALL_VERIFIER', 0.004, 0);
      return null;
    }

    const data = (await res.json()) as {
      result?: string;
      score?: number;
      is_disposable?: boolean;
      is_accept_all?: boolean;
    };
    const parsed = parseBounceBanVerdict(data);
    if (!parsed.status) {
      await reconcileReservedBudget(pool, workspaceId, 'BOUNCEBAN_CATCHALL_VERIFIER', 0.004, 0);
      return null;
    }
    return parsed;
  } catch {
    await reconcileReservedBudget(pool, workspaceId, 'BOUNCEBAN_CATCHALL_VERIFIER', 0.004, 0);
    return null;
  }
}

export async function verifyEmailDeliverability(
  pool: pg.Pool,
  workspaceId: string,
  email: string,
): Promise<DeliverabilityStatus> {
  const clean = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)) return 'INVALID';
  if (isCustomerSupportEmail(clean)) return 'CS_BLOCKED';

  const aisaKey = await getAisaApiKey(pool, workspaceId);

  // 1. Free direct SMTP check first (resolves non-Catch-All domains at $0)
  const domain = clean.split('@')[1];
  const smtp = await probeDomainEmailsViaSmtp(domain, [clean]).catch(() => null);
  const smtpVerdict = smtp?.verdicts[clean];
  if (smtpVerdict === 'NO_MX') return 'INVALID';
  if (smtpVerdict === 'DELIVERABLE' || smtpVerdict === 'INVALID') return smtpVerdict;

  // 2. AIsa Unified Gateway ONLY (pay-per-result, $0 on unknown; no standalone official keys)
  if (aisaKey && !isAisaInBalanceCooldown()) {
    const aisaV = await aisaVerifyEmail(pool, workspaceId, aisaKey, clean);
    if (aisaV.ok && aisaV.parsed?.status) return aisaV.parsed.status;
    if (!isAisaInBalanceCooldown()) {
      const aisaMv = await aisaMillionVerifierVerify(pool, workspaceId, aisaKey, clean);
      if (aisaMv.ok && aisaMv.status) return aisaMv.status;
    }
  }

  if (smtpVerdict === 'CATCH_ALL') return 'CATCH_ALL';
  return (await checkDomainHasMx(domain)) ? 'MX_VALID' : 'INVALID';
}

async function tryApolloWaterfall(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  domain: string,
  targetTitles: string[],
  apolloKey: string,
): Promise<{ attempted: boolean; foundCount: number; deliverableCount: number }> {
  if (!apolloKey || !domain || !(await canSpendBudget(pool, workspaceId, 0.05))) {
    return { attempted: false, foundCount: 0, deliverableCount: 0 };
  }

  let foundCount = 0;
  let deliverableCount = 0;
  try {
    const res = await fetch('https://api.apollo.io/api/v1/mixed_people/api_search', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Api-Key': apolloKey,
      },
      body: JSON.stringify({
        q_organization_domains_list: [domain],
        person_titles: targetTitles,
        page: 1,
        per_page: 4,
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return { attempted: true, foundCount: 0, deliverableCount: 0 };

    await recordApiSpend(pool, workspaceId, 'APOLLO_PEOPLE_WATERFALL', 0.03);
    const data = (await res.json()) as {
      people?: Array<{
        id?: string;
        name?: string;
        first_name?: string;
        last_name?: string;
        title?: string;
        email?: string;
        linkedin_url?: string;
        organization?: { estimated_num_employees?: number; name?: string };
      }>;
    };

    const orgHeadcount = data.people?.find((p) => Number(p.organization?.estimated_num_employees) > 0)?.organization?.estimated_num_employees;
    if (orgHeadcount) {
      await pool.query(
        'UPDATE brands SET estimated_headcount = COALESCE(estimated_headcount, $2), updated_at = NOW() WHERE id = $1',
        [brandId, orgHeadcount],
      );
    }

    for (const p of (data.people || []).slice(0, 3)) {
      const fullName = (p.name || `${p.first_name || ''} ${p.last_name || ''}`).trim();
      let email = (p.email || '').trim().toLowerCase();
      let linkedinUrl = p.linkedin_url || '';
      let jobTitle = p.title || '';

      // Apollo api_search returns redacted emails (empty or email_not_unlocked@domain.com); unlock via /people/match
      if ((!email || email.includes('email_not_unlocked')) && (await canSpendBudget(pool, workspaceId, 0.04))) {
        try {
          const matchRes = await fetch('https://api.apollo.io/api/v1/people/match', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Api-Key': apolloKey,
            },
            body: JSON.stringify({
              ...(p.id ? { id: p.id } : {}),
              ...(p.first_name ? { first_name: p.first_name } : {}),
              ...(p.last_name ? { last_name: p.last_name } : {}),
              domain,
              ...(linkedinUrl ? { linkedin_url: linkedinUrl } : {}),
              reveal_personal_emails: false,
            }),
            signal: AbortSignal.timeout(10_000),
          });
          if (matchRes.ok) {
            const matchJson = (await matchRes.json()) as {
              person?: { email?: string; linkedin_url?: string; title?: string; organization?: { estimated_num_employees?: number } };
            };
            const unlocked = String(matchJson.person?.email || '').trim().toLowerCase();
            if (unlocked && !unlocked.includes('email_not_unlocked')) {
              email = unlocked;
              await recordApiSpend(pool, workspaceId, 'APOLLO_PEOPLE_WATERFALL', 0.03);
            }
            if (matchJson.person?.linkedin_url) linkedinUrl = matchJson.person.linkedin_url;
            if (matchJson.person?.title) jobTitle = matchJson.person.title;
            if (matchJson.person?.organization?.estimated_num_employees) {
              await pool.query(
                'UPDATE brands SET estimated_headcount = COALESCE(estimated_headcount, $2), updated_at = NOW() WHERE id = $1',
                [brandId, matchJson.person.organization.estimated_num_employees],
              );
            }
          }
        } catch {
          // keep search metadata if match fails
        }
      }

      if (email.includes('email_not_unlocked')) email = '';
      const role = mapTitleToSeniority(jobTitle);
      if (role === 'OTHER_IRRELEVANT') continue;

      const deliverability = email
        ? await verifyEmailDeliverability(pool, workspaceId, email)
        : linkedinUrl
          ? 'LINKEDIN_ONLY'
          : 'UNCHECKED';

      await upsertContact(pool, workspaceId, brandId, {
        fullName: fullName || 'Operations Executive',
        jobTitle,
        seniorityRole: role,
        email,
        deliverability,
        linkedinUrl,
        sourceProvider: 'APOLLO_API',
        sourceUrl: linkedinUrl || `https://${domain}`,
      });
      foundCount++;
      if (['DELIVERABLE', 'MX_VALID', 'CATCH_ALL'].includes(deliverability)) deliverableCount++;
    }
  } catch {
    // graceful fallthrough
  }
  return { attempted: true, foundCount, deliverableCount };
}

/**
 * Plan B Waterfall Node 1: Icypeas (`$19/mo`, non-expiring credits, 0 credits if not found).
 * Finds & verifies work emails for already-identified decision makers missing emails.
 */
async function tryIcypeasEnrichForNamedExecs(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  domain: string,
  icypeasKey: string,
): Promise<{ attempted: boolean; deliverableCount: number }> {
  if (!icypeasKey || !domain || !(await canSpendBudget(pool, workspaceId, 0.025))) {
    return { attempted: false, deliverableCount: 0 };
  }

  const execRows = await pool.query<{
    id: string;
    full_name: string;
    job_title: string;
    seniority_role: string;
    linkedin_url: string;
    source_url: string;
  }>(
    `SELECT id, full_name, job_title, seniority_role, linkedin_url, source_url
     FROM contacts
     WHERE workspace_id = $1 AND brand_id = $2
       AND email = ''
       AND COALESCE(rejected_by_user, FALSE) = FALSE
       AND COALESCE(tenure_status, 'UNCONFIRMED') <> 'LIKELY_DEPARTED'
       AND seniority_role IN ('FOUNDER', 'OPS_SUPPLY_CHAIN', 'SOURCING', 'PRODUCT_DEV', 'BUYER')
     ORDER BY COALESCE(confidence_score, 50) DESC, (seniority_role = 'FOUNDER') DESC, (linkedin_url <> '') DESC, created_at ASC
     LIMIT 3`,
    [workspaceId, brandId],
  );
  if (execRows.rows.length === 0) return { attempted: false, deliverableCount: 0 };

  let attempted = false;
  let deliverableCount = 0;

  for (const row of execRows.rows) {
    const parts = row.full_name.trim().split(/\s+/);
    if (parts.length < 2) continue;
    if (!(await canSpendBudget(pool, workspaceId, 0.02))) break;

    attempted = true;
    const firstname = parts[0];
    const lastname = parts.slice(1).join(' ');

    try {
      const initRes = await fetch('https://app.icypeas.com/api/email-search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: icypeasKey,
        },
        body: JSON.stringify({ firstname, lastname, domainOrCompany: domain }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!initRes.ok) continue;

      const initData = (await initRes.json()) as { item?: { _id?: string }; _id?: string };
      const taskId = initData.item?._id || initData._id || '';
      if (!taskId) continue;

      let foundEmail = '';
      let certainty = '';
      for (let poll = 0; poll < 8; poll++) {
        await new Promise((r) => setTimeout(r, 2000));
        const readRes = await fetch('https://app.icypeas.com/api/bulk-single-searchs/read', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: icypeasKey,
          },
          body: JSON.stringify({ id: taskId }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!readRes.ok) break;
        const readData = (await readRes.json()) as {
          items?: Array<{
            status?: string;
            results?: { emails?: Array<{ email?: string; certainty?: string }> };
          }>;
          item?: {
            status?: string;
            results?: { emails?: Array<{ email?: string; certainty?: string }> };
          };
        };
        const entry = readData.items?.[0] || readData.item;
        const st = String(entry?.status || '').toUpperCase();
        if (['NONE', 'SCHEDULED', 'IN_PROGRESS'].includes(st)) continue;

        const best = entry?.results?.emails?.find((e) => e.email && !isCustomerSupportEmail(e.email));
        if (best?.email) {
          foundEmail = best.email.trim().toLowerCase();
          certainty = String(best.certainty || '').toLowerCase();
        }
        break;
      }

      if (!foundEmail) continue;
      const cls = classifyEmailAddress(foundEmail, domain);
      if (!cls.accepted || cls.blocked) continue;

      await recordApiSpend(pool, workspaceId, 'ICYPEAS_EMAIL_FINDER', 0.019);
      const deliverability =
        certainty === 'ultra_sure' || certainty === 'sure'
          ? 'DELIVERABLE'
          : await verifyEmailDeliverability(pool, workspaceId, foundEmail);

      await upsertContact(pool, workspaceId, brandId, {
        fullName: row.full_name,
        jobTitle: row.job_title,
        seniorityRole: row.seniority_role as SeniorityRole,
        email: foundEmail,
        deliverability,
        linkedinUrl: row.linkedin_url,
        sourceProvider: 'ICYPEAS_API',
        sourceUrl: row.source_url || `https://${domain}`,
        confidenceScore: deliverability === 'DELIVERABLE' ? 94 : 76,
        verificationNotes: `Icypeas 精准寻址 (${certainty || deliverability})`,
      });

      if (['DELIVERABLE', 'CATCH_ALL', 'MX_VALID'].includes(deliverability)) {
        deliverableCount++;
        if (deliverableCount >= 2) break;
      }
    } catch {
      // graceful fallthrough
    }
  }

  return { attempted, deliverableCount };
}

/**
 * Plan B Waterfall Node 2: FullEnrich (`$29/mo`, aggregates 25+ providers, 0 credits if not found).
 * Submits up to 3 named executives in one batch and polls for verified work emails.
 */
async function tryFullEnrichWaterfallForNamedExecs(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  brandName: string,
  domain: string,
  fullEnrichKey: string,
): Promise<{ attempted: boolean; deliverableCount: number }> {
  if (!fullEnrichKey || !domain || !(await canSpendBudget(pool, workspaceId, 0.06))) {
    return { attempted: false, deliverableCount: 0 };
  }

  const execRows = await pool.query<{
    id: string;
    full_name: string;
    job_title: string;
    seniority_role: string;
    linkedin_url: string;
    source_url: string;
  }>(
    `SELECT id, full_name, job_title, seniority_role, linkedin_url, source_url
     FROM contacts
     WHERE workspace_id = $1 AND brand_id = $2
       AND email = ''
       AND COALESCE(rejected_by_user, FALSE) = FALSE
       AND COALESCE(tenure_status, 'UNCONFIRMED') <> 'LIKELY_DEPARTED'
       AND seniority_role IN ('FOUNDER', 'OPS_SUPPLY_CHAIN', 'SOURCING', 'PRODUCT_DEV', 'BUYER')
     ORDER BY COALESCE(confidence_score, 50) DESC, (seniority_role = 'FOUNDER') DESC, (linkedin_url <> '') DESC, created_at ASC
     LIMIT 3`,
    [workspaceId, brandId],
  );
  const targets = execRows.rows.filter((r) => r.full_name.trim().split(/\s+/).length >= 2);
  if (targets.length === 0) return { attempted: false, deliverableCount: 0 };

  let deliverableCount = 0;
  try {
    const startRes = await fetch('https://app.fullenrich.com/api/v1/contact/enrich/bulk', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${fullEnrichKey}`,
      },
      body: JSON.stringify({
        name: `botein-${brandId.slice(0, 8)}`,
        datas: targets.map((t) => {
          const parts = t.full_name.trim().split(/\s+/);
          return {
            firstname: parts[0],
            lastname: parts.slice(1).join(' '),
            domain,
            company_name: brandName,
            ...(t.linkedin_url ? { linkedin_url: t.linkedin_url } : {}),
            enrich_fields: ['contact.emails'],
            custom: { contact_id: t.id },
          };
        }),
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!startRes.ok) return { attempted: true, deliverableCount: 0 };

    const startJson = (await startRes.json()) as { enrichment_id?: string };
    const enrichmentId = startJson.enrichment_id || '';
    if (!enrichmentId) return { attempted: true, deliverableCount: 0 };

    let resultRows: Array<Record<string, unknown>> = [];
    for (let poll = 0; poll < 10; poll++) {
      await new Promise((r) => setTimeout(r, 3000));
      const getRes = await fetch(`https://app.fullenrich.com/api/v1/contact/enrich/bulk/${encodeURIComponent(enrichmentId)}`, {
        headers: { Authorization: `Bearer ${fullEnrichKey}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!getRes.ok) break;
      const payload = (await getRes.json()) as {
        status?: string;
        datas?: Array<Record<string, unknown>>;
        data?: Array<Record<string, unknown>>;
      };
      const st = String(payload.status || '').toUpperCase();
      if (['CREATED', 'IN_PROGRESS', 'PROCESSING', 'RUNNING'].includes(st)) continue;
      resultRows = payload.datas || payload.data || [];
      break;
    }

    for (let i = 0; i < resultRows.length; i++) {
      const item = resultRows[i];
      const custom = (item.custom || {}) as Record<string, unknown>;
      const target = targets.find((t) => t.id === custom.contact_id) || targets[i];
      if (!target) continue;

      const contactInfo = (item.contact || item.contact_info || item) as Record<string, unknown>;
      const workEmails = Array.isArray(contactInfo.emails)
        ? (contactInfo.emails as Array<{ email?: string; status?: string }>)
        : Array.isArray(contactInfo.work_emails)
          ? (contactInfo.work_emails as Array<{ email?: string; status?: string }>)
          : [];
      const mostProbable =
        typeof contactInfo.most_probable_email === 'string'
          ? contactInfo.most_probable_email
          : workEmails[0]?.email || '';
      const email = String(mostProbable || '').trim().toLowerCase();
      if (!email || isCustomerSupportEmail(email)) continue;

      const cls = classifyEmailAddress(email, domain);
      if (!cls.accepted || cls.blocked) continue;

      await recordApiSpend(pool, workspaceId, 'FULLENRICH_WATERFALL', 0.058);
      const rawStatus = String(
        contactInfo.most_probable_email_status || workEmails[0]?.status || '',
      ).toUpperCase();
      const deliverability =
        rawStatus === 'DELIVERABLE' || rawStatus === 'VALID'
          ? 'DELIVERABLE'
          : await verifyEmailDeliverability(pool, workspaceId, email);

      await upsertContact(pool, workspaceId, brandId, {
        fullName: target.full_name,
        jobTitle: target.job_title,
        seniorityRole: target.seniority_role as SeniorityRole,
        email,
        deliverability,
        linkedinUrl: target.linkedin_url,
        sourceProvider: 'FULLENRICH_API',
        sourceUrl: target.source_url || `https://${domain}`,
        confidenceScore: deliverability === 'DELIVERABLE' ? 95 : 78,
        verificationNotes: `FullEnrich 25+源瀑布流 (${rawStatus || deliverability})`,
      });

      if (['DELIVERABLE', 'CATCH_ALL', 'MX_VALID'].includes(deliverability)) {
        deliverableCount++;
      }
    }
  } catch {
    // graceful fallthrough
  }

  return { attempted: true, deliverableCount };
}

async function tryProspeoEnrichForNamedExecs(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  domain: string,
  prospeoKey: string,
): Promise<{ attempted: boolean; deliverableCount: number }> {
  if (!prospeoKey || !domain || !(await canSpendBudget(pool, workspaceId, 0.05))) {
    return { attempted: false, deliverableCount: 0 };
  }

  const execRows = await pool.query<{
    id: string;
    full_name: string;
    job_title: string;
    seniority_role: string;
    linkedin_url: string;
  }>(
    `SELECT id, full_name, job_title, seniority_role, linkedin_url
     FROM contacts
     WHERE workspace_id = $1 AND brand_id = $2
       AND email = ''
       AND seniority_role IN ('FOUNDER', 'OPS_SUPPLY_CHAIN', 'SOURCING', 'PRODUCT_DEV', 'BUYER')
     ORDER BY (seniority_role = 'FOUNDER') DESC, (linkedin_url <> '') DESC, created_at ASC
     LIMIT 3`,
    [workspaceId, brandId],
  );

  if (execRows.rows.length === 0) return { attempted: false, deliverableCount: 0 };

  let deliverableCount = 0;
  let attempted = false;

  for (const row of execRows.rows) {
    const parts = row.full_name.trim().split(/\s+/);
    if (parts.length < 2 && !row.linkedin_url) continue;
    if (!(await canSpendBudget(pool, workspaceId, 0.03))) break;

    attempted = true;
    const firstName = parts[0] || '';
    const lastName = parts.slice(1).join(' ');

    try {
      const res = await fetch('https://api.prospeo.io/enrich-person', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-KEY': prospeoKey,
        },
        body: JSON.stringify({
          only_verified_email: true,
          data: {
            ...(firstName ? { first_name: firstName } : {}),
            ...(lastName ? { last_name: lastName } : {}),
            company_website: domain,
            ...(row.linkedin_url ? { linkedin_url: row.linkedin_url } : {}),
          },
        }),
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) continue;

      const payload = (await res.json()) as {
        error?: boolean;
        person?: {
          email?: string | { email?: string; status?: string };
          email_status?: string;
          linkedin_url?: string;
          current_job_title?: string;
        };
      };

      if (payload.error || !payload.person) continue;
      const rawEmail =
        typeof payload.person.email === 'string'
          ? payload.person.email
          : payload.person.email?.email || '';
      const email = rawEmail.trim().toLowerCase();
      if (!email || isCustomerSupportEmail(email)) continue;

      await recordApiSpend(pool, workspaceId, 'PROSPEO_EMAIL_FINDER', 0.025);
      const deliverability = await verifyEmailDeliverability(pool, workspaceId, email);

      const mappedProspeoRole = mapTitleToSeniority(payload.person.current_job_title || row.job_title);
      await upsertContact(pool, workspaceId, brandId, {
        fullName: row.full_name,
        jobTitle: payload.person.current_job_title || row.job_title,
        seniorityRole: mappedProspeoRole === 'OTHER_IRRELEVANT' ? (row.seniority_role as SeniorityRole) : mappedProspeoRole,
        email,
        deliverability,
        linkedinUrl: payload.person.linkedin_url || row.linkedin_url,
        sourceProvider: 'PROSPEO_API',
        sourceUrl: payload.person.linkedin_url || row.linkedin_url || `https://${domain}`,
      });

      if (['DELIVERABLE', 'MX_VALID', 'CATCH_ALL'].includes(deliverability)) {
        deliverableCount++;
        if (deliverableCount >= 2) break;
      }
    } catch {
      // ignore network timeout and fall through to Hunter / Permutator
    }
  }

  return { attempted, deliverableCount };
}

async function tryHunterDomainSearch(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  domain: string,
  hunterKey: string,
): Promise<{ attempted: boolean; foundCount: number; deliverableCount: number }> {
  if (!hunterKey || !domain || !(await canSpendBudget(pool, workspaceId, 0.05))) {
    return { attempted: false, foundCount: 0, deliverableCount: 0 };
  }

  let foundCount = 0;
  let deliverableCount = 0;
  try {
    const url = `https://api.hunter.io/v2/domain-search?domain=${encodeURIComponent(domain)}&type=personal&limit=8&api_key=${encodeURIComponent(hunterKey)}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
    if (!res.ok) return { attempted: true, foundCount: 0, deliverableCount: 0 };

    await recordApiSpend(pool, workspaceId, 'HUNTER_DOMAIN_FINDER', 0.04);
    const json = (await res.json()) as {
      data?: {
        emails?: Array<{
          value?: string;
          first_name?: string | null;
          last_name?: string | null;
          position?: string | null;
          linkedin?: string | null;
          confidence?: number;
          sources?: Array<{ uri?: string }>;
        }>;
      };
    };

    const sorted = [...(json.data?.emails || [])]
      .filter((e) => e.value && !isCustomerSupportEmail(e.value))
      .sort((a, b) => (b.confidence || 0) - (a.confidence || 0));

    for (const item of sorted.slice(0, 3)) {
      const email = String(item.value || '').trim().toLowerCase();
      if (!email) continue;
      const emailCls = classifyEmailAddress(email, domain);
      if (!emailCls.accepted || emailCls.blocked) continue;
      const fullName = [item.first_name, item.last_name].filter(Boolean).join(' ').trim() || email.split('@')[0];
      const jobTitle = item.position || 'Hunter Verified Executive';
      const roleFromTitle = item.position ? mapTitleToSeniority(item.position) : emailCls.role;
      const effectiveRole: SeniorityRole = roleFromTitle === 'OTHER_IRRELEVANT' ? emailCls.role : roleFromTitle;
      const li = item.linkedin
        ? item.linkedin.startsWith('http')
          ? item.linkedin
          : `https://${item.linkedin}`
        : '';
      const deliverability = await verifyEmailDeliverability(pool, workspaceId, email);

      await upsertContact(pool, workspaceId, brandId, {
        fullName,
        jobTitle,
        seniorityRole: effectiveRole,
        email,
        deliverability,
        linkedinUrl: li,
        sourceProvider: 'HUNTER_API',
        sourceUrl: item.sources?.[0]?.uri || li || `https://${domain}`,
      });
      foundCount++;
      if (['DELIVERABLE', 'MX_VALID', 'CATCH_ALL'].includes(deliverability)) deliverableCount++;
    }
  } catch {
    // graceful fallthrough
  }
  return { attempted: true, foundCount, deliverableCount };
}

/** Wire AIsa Web Search (SerpApi -> AIsa Smart Search) into the workspace search runtime. */
export async function syncSearchRuntimeFromWorkspace(
  pool: pg.Pool,
  workspaceId: string,
): Promise<{ hasAisaSearch: boolean; runtimeConfig: SearchProviderRuntimeConfig }> {
  const aisaKey = await getAisaApiKey(pool, workspaceId);
  const runtimeConfig: SearchProviderRuntimeConfig = {
    aisaSearchFn: aisaKey
      ? (q, limit) => aisaGoogleWebSearch(pool, workspaceId, aisaKey, q, limit)
      : undefined,
  };
  configureSearchRuntime(runtimeConfig);
  return {
    hasAisaSearch: Boolean(aisaKey),
    runtimeConfig,
  };
}

export { deriveBrandSearchHint };

export function normalizeLinkedinProfileUrl(rawUrl: string): { kind: 'COMPANY' | 'PERSON'; url: string } | null {
  const cleanUrl = rawUrl.split('?')[0].trim();
  if (/linkedin\.com\/(?:posts|recent-activity|pulse|jobs|learning|feed)\//i.test(cleanUrl)) {
    return null;
  }
  const companyMatch = cleanUrl.match(/^https?:\/\/(?:[a-z]+\.)?linkedin\.com\/company\/([a-z0-9_.-]+)/i);
  if (companyMatch) {
    const slug = companyMatch[1].replace(/\/+$/, '').toLowerCase();
    if (!slug || /^\d+$/.test(slug) || /^(share|mycompany|about|jobs|posts|linkedin|company)$/i.test(slug)) return null;
    return { kind: 'COMPANY', url: `https://www.linkedin.com/company/${slug}` };
  }
  const personMatch = cleanUrl.match(/^https?:\/\/(?:[a-z]+\.)?linkedin\.com\/in\/([a-z0-9_.-]+)/i);
  if (personMatch) {
    const slug = personMatch[1].replace(/\/+$/, '');
    if (!slug || slug.length < 4 || /^(dir|search|pub|posts)$/i.test(slug)) return null;
    return { kind: 'PERSON', url: `https://www.linkedin.com/in/${slug}` };
  }
  return null;
}

function doesLinkedinHitMatchPerson(hitUrl: string, hitTitle: string, hitContent: string, fullName: string): boolean {
  const tokens = fullName
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return false;
  const haystack = `${hitUrl} ${hitTitle} ${hitContent}`.toLowerCase();
  const matched = tokens.filter((t) => haystack.includes(t));
  return matched.length >= Math.min(2, tokens.length);
}

export function extractPersonFromSearchHit(
  hit: { title: string; url: string; content: string },
  searchHint = '',
  domain: string | null = null,
): {
  fullName: string;
  jobTitle: string;
} | null {
  const parts = hit.title.replace(/\s*\|\s*LinkedIn.*$/i, '').split(/\s+(?:[-–—|•]|\bat\b)\s+/i);
  const rawName = (parts[0] || '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/,.*$/, '').trim();
  if (!rawName || rawName.length < 3 || rawName.length > 60) return null;
  if (/(linkedin|jobs|hiring|profiles|sign in|company|directory|job description|template|salary|resume)/i.test(rawName)) return null;
  if (rawName.split(/\s+/).length < 2) return null;

  const jobTitle = parts.slice(1).join(' · ').trim();
  const cleanHint = searchHint.trim();
  const alnumName = rawName.toLowerCase().replace(/[^a-z0-9]/g, '');
  const alnumHint = cleanHint.toLowerCase().replace(/[^a-z0-9]/g, '');

  // Reject brand name masquerading as person name (e.g. "Indigo Wild")
  if (alnumHint && alnumName === alnumHint) return null;

  // Guard single-token hints that are also common surnames (e.g. "Eric Dropps" without brand/exec context)
  const hintWords = cleanHint.toLowerCase().split(/\s+/).filter(Boolean);
  const fullText = `${jobTitle} ${hit.content}`.toLowerCase();
  if (hintWords.length === 1 && rawName.toLowerCase().endsWith(` ${hintWords[0]}`)) {
    if (!/\b(founder|co-founder|ceo|coo|president|owner|director|vp|supply|sourcing|operations|laundry|detergent|cleaning|pods)\b/i.test(fullText)) {
      return null;
    }
  }

  // Verify the snippet/title actually references the exact brand phrase or domain rather than loose partial words
  if (cleanHint) {
    const alnumHaystack = `${hit.title} ${hit.content} ${hit.url}`.toLowerCase().replace(/[^a-z0-9]/g, '');
    const domainStem = (domain || '').replace(/^www\./i, '').split('.')[0]?.toLowerCase().replace(/[^a-z0-9]/g, '') || '';
    const hintTokens = cleanHint
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .split(/\s+/)
      .filter((t) => t.length >= 3);

    const exactBrandMatch =
      (alnumHint.length >= 4 && alnumHaystack.includes(alnumHint)) ||
      (domainStem.length >= 4 && alnumHaystack.includes(domainStem));
    const allTokensMatch = alnumHint.length < 6 && hintTokens.length >= 1 && hintTokens.every((t) => alnumHaystack.includes(t));
    if (!exactBrandMatch && !allTokensMatch) return null;

    // Cross-company homonym guard: reject unrelated businesses sharing a brand word (e.g. "Meliora Design", "Renax sports wear", "Love Home Healthcare", "Proofed Bread Co.", "Zero Proofed", "Proofed Right LLC")
    const escapedHint = cleanHint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const homonymRe = new RegExp(
      `\\b${escapedHint}\\s+(?:design|partners|medicine|family\\s+medicine|clinic|hospital|medical|healthcare|health\\s+care|home\\s+care|nursing|assisted\\s+living|sports?\\s*wear|apparel|clothing|fashion|realty|real\\s+estate|law|legal|consulting|bank|financial|capital|ventures|audio|records|studios?|software|technologies|technology|analytics|games?|gaming|academy|school|church|automotive|motors|fitness|gym|bread|bakery|baker|right\\s+llc|editing|proofreading|copywriting|editorial|publishing|media|magazine|press|mortgage|engineering|commodities|dispatch|trucking|brewing|brewery|winery|spirits)\\b`,
      'i',
    );
    const prefixHomonymRe = new RegExp(`\\bzero[-\\s]+${escapedHint}\\b`, 'i');
    if ((homonymRe.test(`${jobTitle} ${hit.content}`) && !homonymRe.test(cleanHint)) || (prefixHomonymRe.test(`${jobTitle} ${hit.content}`) && !prefixHomonymRe.test(cleanHint))) {
      return null;
    }

    // Reject obviously off-industry profiles regardless of brand word position (home healthcare/nursing, sportswear, automotive, editing/proofreading, bakery)
    if (
      /\b(home\s*healthcare|home\s*health\s*care|team\s+love\s+home\s+care|cna\b|registered\s+nurse|lpn\b|assisted\s+living|elderly\s+care|hospice|sports\s*wear|sportswear|itw\s+permatex|gasket|sealant|automotive\s+aftermarket|motorsport|editing\s+ai|content\s+editing|outsourced\s+content|proofread(?:ing|er)?|copyedit(?:ing|or)?|owner\s+and\s+editor|freelance\s+editor|head\s+baker|bakery|bread\s+co\.?|zero\s+proofed|zero[- ]?proof|proofed\s+right|freddie\s+mac|aera\s+technology)\b/i.test(
        `${jobTitle} ${hit.content}`,
      )
    ) {
      return null;
    }

    // Reject departed executives explicitly stating Former / Ex- at this brand
    const departedRe = new RegExp(
      `\\b(?:former|ex[-\\s]|previously|past)\\b[^.\\n]{0,40}\\b${escapedHint}\\b`,
      'i',
    );
    if (departedRe.test(`${jobTitle} ${hit.content}`)) {
      return null;
    }

    // Require an actual buyer/decision-maker role rather than developers, social media leads, nurses, or empty bios
    const inferredRole = mapTitleToSeniority(jobTitle || hit.content.slice(0, 140));
    if (inferredRole === 'OTHER_IRRELEVANT') {
      return null;
    }

    if (
      /\b(student|undergraduate|high school|food server|waitress|unibank|audit partner|realtor|real estate|executive assistant|psychotherapist|health care training|records|audio|full[- ]?stack|web developer|software engineer|social media|content lead|family medicine|salesperson|account manager|public service|community engagement|intern|recruiter)\b/i.test(
        jobTitle,
      ) &&
      !/\b(founder|co-?founder|ceo|coo|owner|president|supply chain|sourcing|procurement)\b/i.test(jobTitle)
    ) {
      return null;
    }
  }

  return { fullName: rawName.slice(0, 100), jobTitle: jobTitle.slice(0, 120) };
}

async function discoverLinkedinProfilesForBrand(
  pool: pg.Pool,
  workspaceId: string,
  brand: { id: string; canonicalName: string; domain: string | null; linkedinUrl: string; hqCountry?: string; icpSegment?: string },
): Promise<{ foundCount: number; companyLinkedinUrl: string }> {
  let foundCount = 0;
  let companyLi = brand.linkedinUrl || '';
  const searchHint = deriveBrandSearchHint(brand.canonicalName, brand.domain);
  const hqCountry = (brand.hqCountry || 'US').toUpperCase();

  const saveCompanyLinkedin = async (liUrl: string, fromVerifiedHomepage = false) => {
    if (!liUrl || companyLi) return;
    if (fromVerifiedHomepage) {
      const check = auditStoredCompanyLinkedinUrl({
        brandName: brand.canonicalName,
        domain: brand.domain,
        linkedinUrl: liUrl,
      });
      if (!check.valid && !check.reason.startsWith('AMBIGUOUS_SINGLE_WORD')) return;
    }
    companyLi = liUrl;
    await pool.query(
      `UPDATE brands SET linkedin_url = COALESCE(NULLIF(linkedin_url, ''), $2), updated_at = NOW()
       WHERE id = $1 AND workspace_id = $3`,
      [brand.id, liUrl, workspaceId],
    );
  };

  const allowDistributorContext = brand.icpSegment === 'B_DISTRIBUTOR';

  // A. Free direct homepage footer LinkedIn extraction if brand still lacks company LinkedIn URL
  if (!companyLi && brand.domain) {
    try {
      const home = await safePublicFetch(`https://${brand.domain}`, { timeoutMs: 4500 });
      if (home.status >= 200 && home.status < 400) {
        const meta = extractHtmlMetadata(home.body);
        for (const candidateUrl of meta.linkedinCompanyUrls) {
          await saveCompanyLinkedin(candidateUrl, true);
          if (companyLi) break;
        }
      }
    } catch {
      // best-effort homepage footer probe
    }
  }

  // B. Named executive -> LinkedIn reverse lookup (fills /in/ URLs on SEC/UK/Impressum officers, strictly guarded)
  const execsMissingLi = await pool.query<{
    full_name: string;
    job_title: string;
    email: string;
    deliverability: string;
    source_url: string;
  }>(
    `SELECT full_name, job_title, email, deliverability, source_url
     FROM contacts
     WHERE workspace_id = $1 AND brand_id = $2
       AND linkedin_url = ''
       AND COALESCE(rejected_by_user, FALSE) = FALSE
       AND seniority_role IN ('FOUNDER', 'OPS_SUPPLY_CHAIN', 'SOURCING', 'PRODUCT_DEV', 'BUYER')
     ORDER BY (seniority_role = 'FOUNDER') DESC, (email <> '') DESC, created_at ASC
     LIMIT 3`,
    [workspaceId, brand.id],
  );

  const hintCompact = searchHint.toLowerCase().replace(/[^a-z0-9]/g, '');
  const domStemCompact = (brand.domain || '').replace(/^www\./i, '').split('.')[0]?.toLowerCase().replace(/[^a-z0-9]/g, '') || '';

  for (const exec of execsMissingLi.rows) {
    if (exec.full_name.trim().split(/\s+/).length < 2) continue;
    try {
      const revHits = await searchSearxng(`"${searchHint}" "${exec.full_name}" site:linkedin.com/in`, 5);
      for (const hit of revHits) {
        const parsedLi = normalizeLinkedinProfileUrl(hit.url);
        if (!parsedLi) continue;
        if (parsedLi.kind === 'COMPANY') {
          const check = evaluateCompanyLinkedinSearchHit({
            brandName: brand.canonicalName,
            domain: brand.domain,
            url: hit.url,
            title: hit.title,
            content: hit.content,
            allowDistributorContext,
          });
          if (check.accepted && check.url) {
            await saveCompanyLinkedin(check.url);
          }
          continue;
        }
        if (!doesLinkedinHitMatchPerson(parsedLi.url, hit.title, hit.content, exec.full_name)) continue;
        const hayCompact = `${hit.title} ${hit.content}`.toLowerCase().replace(/[^a-z0-9]/g, '');
        const brandReferenced =
          (hintCompact.length >= 4 && hayCompact.includes(hintCompact)) ||
          (domStemCompact.length >= 4 && hayCompact.includes(domStemCompact));
        if (!brandReferenced) continue;

        const tenureEval = evaluateExecutiveTenureFromHits(exec.full_name, searchHint, brand.domain, [hit]);
        const mappedRole = mapTitleToSeniority(exec.job_title || '');
        if (mappedRole === 'OTHER_IRRELEVANT') continue;

        await upsertContact(pool, workspaceId, brand.id, {
          fullName: exec.full_name,
          jobTitle: exec.job_title || 'Executive Officer',
          seniorityRole: mappedRole,
          email: exec.email,
          deliverability: (exec.deliverability as 'DELIVERABLE' | 'CATCH_ALL' | 'MX_VALID' | 'LINKEDIN_ONLY' | 'UNCHECKED') || 'LINKEDIN_ONLY',
          linkedinUrl: parsedLi.url,
          sourceProvider: 'LINKEDIN_PUBLIC_INDEX',
          sourceUrl: exec.source_url || parsedLi.url,
          tenureStatus: tenureEval.status,
          confidenceScore: tenureEval.status === 'LIKELY_DEPARTED' ? 25 : 82,
          verificationNotes: tenureEval.status === 'LIKELY_DEPARTED' ? 'LinkedIn 履历疑似已离职' : '实名高管 LinkedIn 反查核验通过',
        });
        foundCount++;
        break;
      }
    } catch {
      // best-effort reverse lookup
    }
  }

  // C. General LinkedIn executive discovery if still < 2 executives with LinkedIn URLs
  const liExecCount = Number(
    (
      await pool.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM contacts
         WHERE workspace_id = $1 AND brand_id = $2
           AND linkedin_url <> ''
           AND COALESCE(rejected_by_user, FALSE) = FALSE
           AND seniority_role IN ('FOUNDER', 'OPS_SUPPLY_CHAIN', 'SOURCING', 'PRODUCT_DEV', 'BUYER')`,
        [workspaceId, brand.id],
      )
    ).rows[0]?.cnt || 0,
  );

  if (liExecCount < 2 || !companyLi) {
    try {
      // Anchor short or single-word brand names with domain or cleaning/homecare terms to block global namesakes
      const hintWords = searchHint.trim().split(/\s+/).filter(Boolean);
      const needsIndustryAnchor = hintWords.length === 1 && searchHint.length < 11;
      const anchorClause = needsIndustryAnchor
        ? brand.domain
          ? `("${brand.domain}" OR laundry OR cleaning OR detergent OR household OR fragrance)`
          : `(laundry OR cleaning OR detergent OR household OR fragrance)`
        : '';
      const roleQuery = `site:linkedin.com/in "${searchHint}" ${anchorClause} (Founder OR CEO OR COO OR Owner OR "Supply Chain" OR Operations OR Sourcing OR Procurement OR "Product Development" OR Packaging OR Buyer)`.replace(/\s+/g, ' ').trim();
      const hits = await searchSearxng(roleQuery, 8);

      const candidates: Array<LinkedinCandidateInput & { mappedRole: SeniorityRole }> = [];
      const seenLi = new Set<string>();
      for (const hit of hits) {
        const parsedLi = normalizeLinkedinProfileUrl(hit.url);
        if (!parsedLi) continue;
        if (parsedLi.kind === 'COMPANY') {
          const check = evaluateCompanyLinkedinSearchHit({
            brandName: brand.canonicalName,
            domain: brand.domain,
            url: hit.url,
            title: hit.title,
            content: hit.content,
            allowDistributorContext,
          });
          if (check.accepted && check.url) {
            await saveCompanyLinkedin(check.url);
          }
          continue;
        }
        if (seenLi.has(parsedLi.url)) continue;
        const person = extractPersonFromSearchHit(hit, searchHint, brand.domain);
        if (!person) continue;
        const role = mapTitleToSeniority(person.jobTitle);
        if (role === 'OTHER_IRRELEVANT') continue;
        seenLi.add(parsedLi.url);
        candidates.push({
          id: `li_${candidates.length}`,
          fullName: person.fullName,
          jobTitle: person.jobTitle,
          snippet: hit.content || hit.title,
          url: parsedLi.url,
          mappedRole: role,
        });
      }

      // Batch AI precision adjudication eliminates cross-company homonyms & departed/non-buyer staff
      const verdicts =
        candidates.length > 0
          ? await adjudicateLinkedinCandidatesBatch(
              {
                brandName: brand.canonicalName,
                domain: brand.domain,
                hqCountry,
                icpSegment: brand.icpSegment,
              },
              candidates,
            )
          : null;

      for (const cand of candidates) {
        const v = verdicts?.get(cand.id);
        if (v) {
          if (!v.belongsToBrand || v.role === 'OTHER_IRRELEVANT' || v.confidence < 60) {
            continue;
          }
          await upsertContact(pool, workspaceId, brand.id, {
            fullName: cand.fullName,
            jobTitle: cand.jobTitle,
            seniorityRole: v.role,
            email: '',
            deliverability: 'LINKEDIN_ONLY',
            linkedinUrl: cand.url,
            sourceProvider: 'LINKEDIN_PUBLIC_INDEX',
            sourceUrl: cand.url,
            confidenceScore: v.isCurrentEmployee ? v.confidence : Math.min(20, v.confidence),
            tenureStatus: v.isCurrentEmployee ? 'ACTIVE_CONFIRMED' : 'LIKELY_DEPARTED',
            verificationNotes: `AI 归属核验 (${v.confidence}%): ${v.reason}`,
          });
          foundCount++;
        } else {
          // Graceful deterministic fallback when LLM is unavailable
          await upsertContact(pool, workspaceId, brand.id, {
            fullName: cand.fullName,
            jobTitle: cand.jobTitle,
            seniorityRole: cand.mappedRole,
            email: '',
            deliverability: 'LINKEDIN_ONLY',
            linkedinUrl: cand.url,
            sourceProvider: 'LINKEDIN_PUBLIC_INDEX',
            sourceUrl: cand.url,
            confidenceScore: 68,
            tenureStatus: 'UNCONFIRMED',
            verificationNotes: 'LinkedIn 公开索引 (规则门禁通过)',
          });
          foundCount++;
        }
      }
    } catch {
      // best-effort LinkedIn executive search
    }
  }

  // D. Fallback company LinkedIn lookup when still empty (strictly industry/domain anchored & verified)
  if (!companyLi) {
    try {
      const compAnchor = brand.domain
        ? `("${brand.domain}" OR laundry OR cleaning OR detergent OR household OR fragrance OR soap)`
        : allowDistributorContext
          ? `(wholesale OR distributor OR janitorial OR sanitation OR cleaning OR supermarket)`
          : `(laundry OR cleaning OR detergent OR household OR fragrance OR soap OR homecare)`;
      const compHits = await searchSearxng(`site:linkedin.com/company "${searchHint}" ${compAnchor}`, 5);
      for (const hit of compHits) {
        const check = evaluateCompanyLinkedinSearchHit({
          brandName: brand.canonicalName,
          domain: brand.domain,
          url: hit.url,
          title: hit.title,
          content: hit.content,
          allowDistributorContext,
        });
        if (check.accepted && check.url) {
          await saveCompanyLinkedin(check.url);
          break;
        }
      }
    } catch {
      // best-effort company LinkedIn search
    }
  }

  return { foundCount, companyLinkedinUrl: companyLi };
}

async function countVerifiedExecEmails(pool: pg.Pool, workspaceId: string, brandId: string): Promise<number> {
  const row = (
    await pool.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM contacts
       WHERE workspace_id = $1 AND brand_id = $2
         AND email <> ''
         AND COALESCE(rejected_by_user, FALSE) = FALSE
         AND COALESCE(tenure_status, 'UNCONFIRMED') <> 'LIKELY_DEPARTED'
         AND deliverability = 'DELIVERABLE'
         AND seniority_role IN ('FOUNDER', 'OPS_SUPPLY_CHAIN', 'SOURCING', 'PRODUCT_DEV', 'BUYER')`,
      [workspaceId, brandId],
    )
  ).rows[0];
  return Number(row?.cnt || 0);
}

function isAcceptedPersonalBrandEmail(email: string, brandDomain: string): boolean {
  if (!email || isCustomerSupportEmail(email) || !doesEmailBelongToBrandDomain(email, brandDomain)) return false;
  const cls = classifyEmailAddress(email, brandDomain);
  return cls.accepted && !cls.blocked && cls.role !== 'GENERIC_FALLBACK';
}

function doesEmailBelongToBrandDomain(email: string, brandDomain: string): boolean {
  const emailDom = email.trim().toLowerCase().split('@')[1]?.replace(/^www\./, '') || '';
  const targetDom = brandDomain.trim().toLowerCase().replace(/^www\./, '');
  if (!emailDom || !targetDom) return false;
  return emailDom === targetDom || emailDom.endsWith(`.${targetDom}`) || targetDom.endsWith(`.${emailDom}`);
}

/**
 * AIsa Unified Gateway FIRST:
 * 1) `task_people.find_work_email` ($0.024 fixed_success, $0 on miss) for already-identified named executives;
 * 2) `post_apollo_mixed_people_api_search` ($0.012) + `post_apollo_people_match` ($0.01975) to unlock real names/emails;
 * 3) `hunter.domain-search` ($0.012-$0.024) if still 0 verified exec emails.
 * Strictly enforces brand-domain ownership so cross-company LinkedIn homonyms can NEVER attach another company's email.
 */
async function tryAisaContactWaterfall(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  brandName: string,
  domain: string,
  targetTitles: string[],
  aisaKey: string,
): Promise<{ attempted: boolean; foundCount: number; deliverableCount: number; usedApollo: boolean; usedHunter: boolean }> {
  if (!aisaKey || !domain || isAisaInBalanceCooldown()) {
    return { attempted: false, foundCount: 0, deliverableCount: 0, usedApollo: false, usedHunter: false };
  }

  let attempted = false;
  let foundCount = 0;
  let deliverableCount = 0;
  let usedApollo = false;
  let usedHunter = false;

  // Step A: Resolve verified work emails for already-known decision makers missing emails (miss = $0!)
  const candidates = await pool.query<{
    id: string;
    full_name: string;
    job_title: string;
    seniority_role: string;
    linkedin_url: string;
    source_url: string;
  }>(
    `SELECT id, full_name, job_title, seniority_role, linkedin_url, source_url
     FROM contacts
     WHERE workspace_id = $1 AND brand_id = $2
       AND COALESCE(rejected_by_user, FALSE) = FALSE
       AND COALESCE(tenure_status, 'UNCONFIRMED') <> 'LIKELY_DEPARTED'
       AND (email = '' OR deliverability IN ('INVALID', 'UNCHECKED', 'LINKEDIN_ONLY'))
       AND seniority_role IN ('FOUNDER', 'OPS_SUPPLY_CHAIN', 'SOURCING', 'PRODUCT_DEV', 'BUYER')
     ORDER BY COALESCE(confidence_score, 50) DESC, (seniority_role = 'FOUNDER') DESC, (linkedin_url <> '') DESC
     LIMIT 3`,
    [workspaceId, brandId],
  );

  const resolveWorkEmailViaAisaChain = async (input: {
    fullName: string;
    linkedinUrl?: string;
  }): Promise<{
    email: string;
    deliverability: 'DELIVERABLE' | 'CATCH_ALL' | 'MX_VALID';
    confidence: number;
    note: string;
    sourceProvider: string;
  } | null> => {
    const cleanName = input.fullName.trim();
    const parts = cleanName.split(/\s+/).filter(Boolean);
    const hasTwoNames = parts.length >= 2;
    const firstName = hasTwoNames ? parts[0] : undefined;
    const lastName = hasTwoNames ? parts[parts.length - 1] : undefined;

    // 1. AIsa multi-vendor task (cheapest, $0 on miss)
    const found = await aisaFindWorkEmail(pool, workspaceId, aisaKey, {
      fullName: hasTwoNames ? cleanName : undefined,
      firstName,
      lastName,
      companyDomain: domain,
      companyName: brandName,
      linkedinUrl: input.linkedinUrl || undefined,
    });
    if (found.reason === 'INSUFFICIENT_BALANCE') return null;
    if (
      found.ok &&
      found.parsed &&
      isAcceptedPersonalBrandEmail(found.parsed.email, domain)
    ) {
      return {
        email: found.parsed.email,
        deliverability: found.parsed.deliverability,
        confidence: found.parsed.confidence,
        note: found.parsed.note,
        sourceProvider: 'AISA_WORK_EMAIL_TASK',
      };
    }

    // 2. FullEnrich 15+ source waterfall via AIsa ($0 on miss; high hit rate on LinkedIn URL / SMB DTC)
    if (!isAisaInBalanceCooldown() && (input.linkedinUrl || hasTwoNames)) {
      const fe = await aisaFullEnrichWorkEmail(pool, workspaceId, aisaKey, {
        firstName,
        lastName,
        companyDomain: domain,
        companyName: brandName,
        linkedinUrl: input.linkedinUrl || undefined,
      });
      if (fe.reason === 'INSUFFICIENT_BALANCE') return null;
      if (
        fe.ok &&
        fe.parsed &&
        isAcceptedPersonalBrandEmail(fe.parsed.email, domain)
      ) {
        return {
          email: fe.parsed.email,
          deliverability: fe.parsed.deliverability,
          confidence: fe.parsed.confidence,
          note: fe.parsed.note,
          sourceProvider: 'AISA_FULLENRICH',
        };
      }
    }

    // 3. Findymail via AIsa (high-precision low-bounce fallback when full name + domain are available)
    if (!isAisaInBalanceCooldown() && hasTwoNames && domain) {
      const fm = await aisaFindymailSearchName(pool, workspaceId, aisaKey, {
        fullName: cleanName,
        companyDomain: domain,
      });
      if (fm.reason === 'INSUFFICIENT_BALANCE') return null;
      if (
        fm.ok &&
        fm.parsed &&
        isAcceptedPersonalBrandEmail(fm.parsed.email, domain)
      ) {
        return {
          email: fm.parsed.email,
          deliverability: fm.parsed.deliverability,
          confidence: fm.parsed.confidence,
          note: fm.parsed.note,
          sourceProvider: 'AISA_FINDYMAIL',
        };
      }
    }

    return null;
  };

  for (const c of candidates.rows) {
    if (isAisaInBalanceCooldown()) break;
    const parts = c.full_name.trim().split(/\s+/);
    if (parts.length < 2 && !c.linkedin_url) continue;
    attempted = true;

    const hit = await resolveWorkEmailViaAisaChain({
      fullName: c.full_name,
      linkedinUrl: c.linkedin_url || undefined,
    });
    if (hit) {
      await upsertContact(pool, workspaceId, brandId, {
        fullName: c.full_name,
        jobTitle: c.job_title,
        seniorityRole: c.seniority_role as SeniorityRole,
        email: hit.email,
        deliverability: hit.deliverability,
        linkedinUrl: c.linkedin_url,
        sourceProvider: hit.sourceProvider,
        sourceUrl: c.source_url || c.linkedin_url || `https://${domain}`,
        confidenceScore: hit.confidence,
        verificationNotes: hit.note,
      });
      foundCount++;
      deliverableCount++;
      if ((await countVerifiedExecEmails(pool, workspaceId, brandId)) >= 2) {
        return { attempted, foundCount, deliverableCount, usedApollo, usedHunter };
      }
    }
  }

  // Step B: If still < 2 verified exec emails, search Apollo via AIsa and unlock matching decision makers via post_apollo_people_match
  if (!isAisaInBalanceCooldown() && (await countVerifiedExecEmails(pool, workspaceId, brandId)) < 2) {
    attempted = true;
    const apolloRes = await aisaApolloPeopleSearch(pool, workspaceId, aisaKey, domain, targetTitles);
    if (apolloRes.ok) {
      usedApollo = true;
      const rolePriority: Record<string, number> = {
        SOURCING: 5,
        FOUNDER: 4,
        OPS_SUPPLY_CHAIN: 4,
        PRODUCT_DEV: 3,
        BUYER: 3,
        WHOLESALE_CHANNEL: 2,
      };
      const rankedPeople = [...apolloRes.people]
        .filter((p) => mapTitleToSeniority(p.title || '') !== 'OTHER_IRRELEVANT')
        .sort((a, b) => {
          const pa = rolePriority[mapTitleToSeniority(a.title || '')] || 0;
          const pb = rolePriority[mapTitleToSeniority(b.title || '')] || 0;
          if (pb !== pa) return pb - pa;
          return Number(Boolean(b.has_email)) - Number(Boolean(a.has_email));
        });

      for (const p of rankedPeople.slice(0, 3)) {
        if (isAisaInBalanceCooldown()) break;
        const prelimRole = mapTitleToSeniority(p.title || '');
        if (prelimRole === 'OTHER_IRRELEVANT') continue;

        let fullName = (p.name || `${p.first_name || ''} ${p.last_name || ''}`).trim();
        let email = (p.email || '').trim().toLowerCase();
        if (email.includes('email_not_unlocked')) email = '';
        let emailStatus = String(p.email_status || '').toLowerCase();
        let linkedinUrl = p.linkedin_url || '';
        let jobTitle = p.title || '';

        // Apollo search obfuscates last names and redacts emails; unlock via post_apollo_people_match using person `id`
        if ((!email || !p.last_name) && p.id) {
          const matched = await aisaApolloPeopleMatch(pool, workspaceId, aisaKey, {
            id: p.id,
            domain,
          });
          if (matched.reason === 'INSUFFICIENT_BALANCE') break;
          if (matched.ok && matched.person) {
            const mp = matched.person;
            const unlockedName = (mp.name || `${mp.first_name || ''} ${mp.last_name || ''}`).trim();
            if (unlockedName) fullName = unlockedName;
            if (mp.title) jobTitle = mp.title;
            if (mp.linkedin_url) linkedinUrl = mp.linkedin_url;
            if (mp.email_status) emailStatus = String(mp.email_status).toLowerCase();
            const unlockedEmail = String(mp.email || '').trim().toLowerCase();
            if (unlockedEmail && !unlockedEmail.includes('email_not_unlocked')) {
              email = unlockedEmail;
            }
            if (mp.organization?.estimated_num_employees) {
              await pool.query(
                'UPDATE brands SET estimated_headcount = COALESCE(estimated_headcount, $2), updated_at = NOW() WHERE id = $1',
                [brandId, mp.organization.estimated_num_employees],
              );
            }
          }
        }

        const role = mapTitleToSeniority(jobTitle);
        if (role === 'OTHER_IRRELEVANT' || !fullName) continue;

        let deliverability: DeliverabilityStatus | 'LINKEDIN_ONLY' | 'UNCHECKED' = linkedinUrl ? 'LINKEDIN_ONLY' : 'UNCHECKED';
        let confidence = 70;
        let note = 'AIsa Apollo 解锁实名决策人';

        if (email && isAcceptedPersonalBrandEmail(email, domain)) {
          if (emailStatus === 'verified') {
            deliverability = 'DELIVERABLE';
            confidence = 93;
            note = 'AIsa Apollo 实测可直达 (Verified)';
          } else {
            deliverability = await verifyEmailDeliverability(pool, workspaceId, email);
            confidence = deliverability === 'DELIVERABLE' ? 93 : deliverability === 'CATCH_ALL' ? 68 : 65;
            note = `AIsa Apollo 解锁 + 核验 (${deliverability})`;
          }
        } else {
          email = '';
          if (fullName.split(/\s+/).length >= 2 || linkedinUrl) {
            const hit = await resolveWorkEmailViaAisaChain({
              fullName,
              linkedinUrl: linkedinUrl || undefined,
            });
            if (hit) {
              email = hit.email;
              deliverability = hit.deliverability;
              confidence = hit.confidence;
              note = `AIsa Apollo + ${hit.note}`;
            }
          }
        }

        if (!email && !linkedinUrl) continue;
        if (deliverability === 'INVALID') continue;
        await upsertContact(pool, workspaceId, brandId, {
          fullName,
          jobTitle,
          seniorityRole: role,
          email,
          deliverability,
          linkedinUrl,
          sourceProvider: email ? 'AISA_APOLLO_WATERFALL' : 'AISA_APOLLO_PEOPLE',
          sourceUrl: linkedinUrl || `https://${domain}`,
          confidenceScore: confidence,
          verificationNotes: note,
        });
        foundCount++;
        if (['DELIVERABLE', 'MX_VALID', 'CATCH_ALL'].includes(deliverability)) deliverableCount++;
        if ((await countVerifiedExecEmails(pool, workspaceId, brandId)) >= 2) break;
      }
    }
  }

  // Step C: If still 0 verified exec emails, try Hunter domain search via AIsa (executive/senior first)
  if (!isAisaInBalanceCooldown() && (await countVerifiedExecEmails(pool, workspaceId, brandId)) === 0) {
    attempted = true;
    const hunterRes = await aisaHunterDomainSearch(pool, workspaceId, aisaKey, domain);
    if (hunterRes.ok) {
      usedHunter = true;
      for (const e of hunterRes.emails.slice(0, 6)) {
        const email = (e.value || '').trim().toLowerCase();
        if (!isAcceptedPersonalBrandEmail(email, domain)) continue;
        const jobTitle = e.position || '';
        const role = mapTitleToSeniority(jobTitle);
        if (role === 'OTHER_IRRELEVANT') continue;
        const fullName = `${e.first_name || ''} ${e.last_name || ''}`.trim();
        if (!fullName) continue;

        const verStatus = String(e.verification?.status || '').toLowerCase();
        const deliverability: DeliverabilityStatus =
          verStatus === 'valid'
            ? 'DELIVERABLE'
            : verStatus === 'accept_all'
              ? 'CATCH_ALL'
              : await verifyEmailDeliverability(pool, workspaceId, email);
        if (deliverability === 'INVALID') continue;

        await upsertContact(pool, workspaceId, brandId, {
          fullName,
          jobTitle,
          seniorityRole: role,
          email,
          deliverability,
          linkedinUrl: e.linkedin || '',
          sourceProvider: 'AISA_HUNTER_DOMAIN',
          sourceUrl: e.linkedin || `https://${domain}`,
          confidenceScore: deliverability === 'DELIVERABLE' ? Math.max(88, Number(e.confidence) || 90) : 68,
          verificationNotes: `AIsa Hunter 域名检索 (${verStatus || deliverability})`,
        });
        foundCount++;
        if (['DELIVERABLE', 'MX_VALID', 'CATCH_ALL'].includes(deliverability)) deliverableCount++;
      }
    }
  }

  return { attempted, foundCount, deliverableCount, usedApollo, usedHunter };
}

export async function runPeopleWaterfallForBrand(
  pool: pg.Pool,
  workspaceId: string,
  brand: {
    id: string;
    canonicalName: string;
    domain: string | null;
    estimatedHeadcount?: number | null;
    icpSegment?: string;
  },
): Promise<{
  foundCount: number;
  deliverableCount: number;
  usedAisa: boolean;
  usedApollo: boolean;
  usedIcypeas: boolean;
  usedFullEnrich: boolean;
  usedProspeo: boolean;
  usedHunter: boolean;
  secMatched: boolean;
  ukChMatched: boolean;
  legalHits: number;
  learnedPattern: EmailPatternKind | null;
  offSiteHits: number;
  permutedDeliverable: number;
}> {
  await syncSearchRuntimeFromWorkspace(pool, workspaceId);
  const aisaKey = await getAisaApiKey(pool, workspaceId);

  let foundCount = 0;
  let deliverableCount = 0;
  let usedAisa = false;
  let usedApollo = false;
  const usedIcypeas = false;
  const usedFullEnrich = false;
  const usedProspeo = false;
  let usedHunter = false;
  let secMatched = false;
  let ukChMatched = false;
  let legalHits = 0;
  let learnedPattern: EmailPatternKind | null = null;
  let offSiteHits = 0;
  let permutedDeliverable = 0;

  const targetTitles =
    (brand.estimatedHeadcount ?? 25) < 35 && brand.icpSegment !== 'B_DISTRIBUTOR'
      ? ['Founder', 'Co-Founder', 'CEO', 'COO', 'Head of Operations', 'Supply Chain']
      : ['VP of Operations', 'Head of Supply Chain', 'Director of Sourcing', 'Procurement Manager', 'Director of Product Development', 'Packaging Manager'];

  // STAGE 1 (FREE): SEC Form D (strictly US) + UK Companies House + Legal/Impressum/Team Pages + LinkedIn Public Index + External PR/Social
  const brandCtxRow = (
    await pool.query<{ metadata: Record<string, unknown>; aliases: string[]; linkedin_url: string; hq_country: string }>(
      'SELECT metadata, aliases, linkedin_url, hq_country FROM brands WHERE id = $1',
      [brand.id],
    )
  ).rows[0];
  const hqCountry = (brandCtxRow?.hq_country || 'US').toUpperCase();
  const domainCc = inferCountryFromCcTld(brand.domain);
  const isUsEligible = (hqCountry === 'US' || hqCountry === '') && (!domainCc || domainCc === 'US');

  let verifiedNow = await countVerifiedExecEmails(pool, workspaceId, brand.id);

  // Run independent Stage 1 FREE sources concurrently (SEC Form D + UK Companies House + Legal/Impressum + PR/Social)
  const [secRes, ukRes, legalRes, extRes] = await Promise.all([
    isUsEligible && !brandCtxRow?.metadata?.sec_cik
      ? (async () => {
          const skuRows = (
            await pool.query<{ title: string }>(
              'SELECT title FROM brand_skus WHERE workspace_id = $1 AND brand_id = $2 LIMIT 4',
              [workspaceId, brand.id],
            )
          ).rows;
          return lookupSecFormDForBrand(pool, workspaceId, brand.id, brand.canonicalName, {
            domain: brand.domain,
            aliases: brandCtxRow?.aliases || [],
            hqCountry,
            sampleSkus: skuRows.map((s) => s.title),
          }).catch(() => null);
        })()
      : Promise.resolve(null),
    (hqCountry === 'UK' || hqCountry === 'GB' || Boolean(brand.domain && /\.uk$/i.test(brand.domain))) && !brandCtxRow?.metadata?.uk_ch_number
      ? lookupUkCompaniesHouseForBrand(pool, workspaceId, brand.id, brand.canonicalName).catch(() => null)
      : Promise.resolve(null),
    verifiedNow < 2 && brand.domain
      ? discoverLegalAndTeamContacts(pool, workspaceId, brand.id, brand.domain, hqCountry).catch(() => ({
          contactsUpserted: 0,
          emailsFound: 0,
          phoneFound: '',
        }))
      : Promise.resolve({ contactsUpserted: 0, emailsFound: 0, phoneFound: '' }),
    verifiedNow < 2 && brand.domain
      ? discoverExternalPrSocialContacts(
          pool,
          workspaceId,
          brand.id,
          brand.canonicalName,
          brand.domain,
          isCustomerSupportEmail,
        ).catch(() => ({ hitsCount: 0, contactsUpserted: 0 }))
      : Promise.resolve({ hitsCount: 0, contactsUpserted: 0 }),
  ]);

  if (secRes?.matched) {
    secMatched = true;
    foundCount += secRes.officersUpserted;
  }
  if (ukRes?.matched) {
    ukChMatched = true;
    foundCount += ukRes.officersUpserted;
  }
  legalHits = legalRes.contactsUpserted;
  foundCount += legalRes.contactsUpserted;
  offSiteHits = extRes.hitsCount;
  foundCount += extRes.contactsUpserted;

  // Skip LinkedIn discovery if brand already has >= 2 verified DELIVERABLE executive emails
  verifiedNow = await countVerifiedExecEmails(pool, workspaceId, brand.id);
  if (verifiedNow < 2) {
    const liRes = await discoverLinkedinProfilesForBrand(pool, workspaceId, {
      id: brand.id,
      canonicalName: brand.canonicalName,
      domain: brand.domain,
      linkedinUrl: brandCtxRow?.linkedin_url || '',
      hqCountry,
      icpSegment: brand.icpSegment,
    }).catch(() => ({ foundCount: 0, companyLinkedinUrl: brandCtxRow?.linkedin_url || '' }));
    foundCount += liRes.foundCount;
  }

  // Verify UNCHECKED emails using FREE direct SMTP first, then BounceBan (for Catch-All) / MillionVerifier
  let domainCatchAll = false;
  let brandSmtpMailboxCheckOk = false;
  const cleanBrandDomain = (brand.domain || '').replace(/^www\./i, '').trim().toLowerCase();

  const unchecked = await pool.query<{ id: string; email: string }>(
    `SELECT id, email FROM contacts
     WHERE workspace_id = $1 AND brand_id = $2
       AND email <> '' AND deliverability = 'UNCHECKED'
       AND COALESCE(rejected_by_user, FALSE) = FALSE`,
    [workspaceId, brand.id],
  );
  const byDom = new Map<string, Array<{ id: string; email: string }>>();
  for (const row of unchecked.rows) {
    const dom = row.email.split('@')[1]?.toLowerCase() || '';
    if (!dom) continue;
    if (!byDom.has(dom)) byDom.set(dom, []);
    byDom.get(dom)!.push(row);
  }

  for (const [dom, rows] of byDom.entries()) {
    const smtpRes = await probeDomainEmailsViaSmtp(
      dom,
      rows.map((r) => r.email),
    ).catch(() => null);
    if (dom === cleanBrandDomain && smtpRes) {
      domainCatchAll = smtpRes.isCatchAll;
      brandSmtpMailboxCheckOk = smtpRes.mailboxValidationSupported;
    }
    for (const row of rows) {
      const rawV = smtpRes?.verdicts[row.email.toLowerCase()];
      let finalStatus: DeliverabilityStatus =
        rawV === 'NO_MX' ? 'INVALID' : rawV || ((await checkDomainHasMx(dom)) ? 'MX_VALID' : 'INVALID');
      let note =
        finalStatus === 'DELIVERABLE'
          ? '直连 SMTP 250 OK 实测可直达'
          : finalStatus === 'CATCH_ALL'
            ? '直连 SMTP 判定 Catch-All 全收邮局'
            : finalStatus === 'INVALID'
              ? '直连 SMTP/MX 实测邮箱无效'
              : 'DNS MX 有效';
      let conf = finalStatus === 'DELIVERABLE' ? 92 : finalStatus === 'CATCH_ALL' ? 62 : finalStatus === 'INVALID' ? 0 : 65;

      // Escalate Catch-All / uncertain mailboxes strictly via AIsa Unified Gateway (verify_email -> AIsa MillionVerifier)
      if ((finalStatus === 'CATCH_ALL' || finalStatus === 'MX_VALID') && aisaKey && !isAisaInBalanceCooldown()) {
        const aisaV = await aisaVerifyEmail(pool, workspaceId, aisaKey, row.email);
        if (aisaV.ok && aisaV.parsed?.status) {
          usedAisa = true;
          finalStatus = aisaV.parsed.status;
          note = aisaV.parsed.note;
          conf = aisaV.parsed.confidence;
        } else if (aisaV.reason !== 'INSUFFICIENT_BALANCE' && finalStatus === 'MX_VALID') {
          const aisaMv = await aisaMillionVerifierVerify(pool, workspaceId, aisaKey, row.email);
          if (aisaMv.ok && aisaMv.status) {
            usedAisa = true;
            finalStatus = aisaMv.status;
            note = `AIsa MillionVerifier: ${aisaMv.status}`;
            conf = aisaMv.status === 'DELIVERABLE' ? 92 : aisaMv.status === 'CATCH_ALL' ? 60 : 0;
          }
        }
      }

      await pool.query(
        `UPDATE contacts
         SET deliverability = $2,
             confidence_score = CASE WHEN $2 = 'INVALID' THEN 0 ELSE GREATEST(COALESCE(confidence_score, 50), $3) END,
             verification_notes = CASE WHEN $4 <> '' THEN $4 ELSE verification_notes END,
             verified_at = NOW()
         WHERE id = $1`,
        [row.id, finalStatus, conf, note],
      );
      if (['DELIVERABLE', 'MX_VALID', 'CATCH_ALL'].includes(finalStatus)) deliverableCount++;
    }
  }

  verifiedNow = await countVerifiedExecEmails(pool, workspaceId, brand.id);

  // STAGE 2 (AISA UNIFIED GATEWAY ONLY — pay-per-result, $0 on miss; stops immediately once >= 2 verified exist):
  if (verifiedNow < 2 && cleanBrandDomain && aisaKey && !isAisaInBalanceCooldown()) {
    const aisaRes = await tryAisaContactWaterfall(
      pool,
      workspaceId,
      brand.id,
      brand.canonicalName,
      cleanBrandDomain,
      targetTitles,
      aisaKey,
    );
    usedAisa = usedAisa || aisaRes.attempted;
    usedApollo = usedApollo || aisaRes.usedApollo;
    usedHunter = usedHunter || aisaRes.usedHunter;
    foundCount += aisaRes.foundCount;
    deliverableCount += aisaRes.deliverableCount;
    verifiedNow = await countVerifiedExecEmails(pool, workspaceId, brand.id);
  }

  // Learn corporate email naming pattern from any known personal email on this brand's domain
  if (cleanBrandDomain) {
    const knownEmails = (
      await pool.query<{ full_name: string; email: string }>(
        `SELECT full_name, email FROM contacts
         WHERE workspace_id = $1 AND brand_id = $2
           AND email <> '' AND deliverability NOT IN ('INVALID', 'CS_BLOCKED')
           AND COALESCE(rejected_by_user, FALSE) = FALSE`,
        [workspaceId, brand.id],
      )
    ).rows;
    learnedPattern = learnDomainEmailPattern(
      knownEmails.map((r) => ({ fullName: r.full_name, email: r.email })),
      cleanBrandDomain,
    );
    if (learnedPattern) {
      await pool.query(
        `UPDATE brands SET
           metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
           updated_at = NOW()
         WHERE id = $1`,
        [brand.id, JSON.stringify({ learned_email_pattern: learnedPattern })],
      );
    }
  }

  // STAGE 3 (SAFE PERMUTATOR — FREE DIRECT SMTP RCPT TO first, plus BounceBan / MillionVerifier when configured):
  // Never guesses on Catch-All domains unless BounceBan is explicitly available to confirm the individual mailbox.
  if (verifiedNow < 2 && cleanBrandDomain) {
    const namedWithoutEmail = await pool.query<{
      full_name: string;
      job_title: string;
      seniority_role: string;
      linkedin_url: string;
      source_url: string;
    }>(
      `SELECT full_name, job_title, seniority_role, linkedin_url, source_url
       FROM contacts
       WHERE workspace_id = $1 AND brand_id = $2
         AND email = ''
         AND COALESCE(rejected_by_user, FALSE) = FALSE
         AND COALESCE(tenure_status, 'UNCONFIRMED') <> 'LIKELY_DEPARTED'
         AND seniority_role IN ('FOUNDER', 'OPS_SUPPLY_CHAIN', 'SOURCING', 'PRODUCT_DEV', 'BUYER')
       ORDER BY COALESCE(confidence_score, 50) DESC, (seniority_role = 'FOUNDER') DESC, (linkedin_url <> '') DESC, created_at ASC
       LIMIT 2`,
      [workspaceId, brand.id],
    );

    if (namedWithoutEmail.rows.length > 0) {
      // Probe domain SMTP capability once if not already probed
      if (!byDom.has(cleanBrandDomain)) {
        const probe = await probeDomainEmailsViaSmtp(cleanBrandDomain, []).catch(() => null);
        if (probe) {
          domainCatchAll = probe.isCatchAll;
          brandSmtpMailboxCheckOk = probe.mailboxValidationSupported;
        }
      }

      if (!domainCatchAll && brandSmtpMailboxCheckOk) {
        // Zero-cost direct SMTP RCPT TO batch permutation (only accepts verified 250 OK)
        for (const exec of namedWithoutEmail.rows) {
          const perms = generateEmailPermutations(exec.full_name, cleanBrandDomain, learnedPattern).slice(0, 5);
          if (perms.length === 0) continue;
          const smtpBatch = await probeDomainEmailsViaSmtp(cleanBrandDomain, perms).catch(() => null);
          if (!smtpBatch) break;
          if (smtpBatch.isCatchAll) {
            domainCatchAll = true;
            break;
          }
          const hitEmail = perms.find((p) => smtpBatch.verdicts[p] === 'DELIVERABLE');
          if (hitEmail) {
            const mappedPermRole = mapTitleToSeniority(exec.job_title);
            await upsertContact(pool, workspaceId, brand.id, {
              fullName: exec.full_name,
              jobTitle: exec.job_title,
              seniorityRole: mappedPermRole === 'OTHER_IRRELEVANT' ? (exec.seniority_role as SeniorityRole) : mappedPermRole,
              email: hitEmail,
              deliverability: 'DELIVERABLE',
              linkedinUrl: exec.linkedin_url,
              sourceProvider: 'EMAIL_PERMUTATOR_SMTP',
              sourceUrl: exec.source_url || `https://${cleanBrandDomain}`,
              confidenceScore: 90,
              verificationNotes: '姓名规律反推 + 直连 SMTP 250 OK 实测通过 (非 Catch-All)',
            });
            permutedDeliverable++;
            deliverableCount++;
            verifiedNow++;
            if (verifiedNow >= 2) break;
          }
        }
      } else if (aisaKey && !isAisaInBalanceCooldown() && learnedPattern && (await canSpendBudget(pool, workspaceId, 0.02))) {
        // On Catch-All domains where we learned the company's exact naming pattern, test the top pattern with AIsa FIRST
        for (const exec of namedWithoutEmail.rows) {
          if (isAisaInBalanceCooldown()) break;
          const topCand = formatEmailForPattern(exec.full_name, cleanBrandDomain, learnedPattern);
          if (!topCand || isCustomerSupportEmail(topCand)) continue;
          const aisaV = await aisaVerifyEmail(pool, workspaceId, aisaKey, topCand);
          if (aisaV.ok && aisaV.parsed?.status === 'DELIVERABLE') {
            usedAisa = true;
            const mappedPermRole = mapTitleToSeniority(exec.job_title);
            await upsertContact(pool, workspaceId, brand.id, {
              fullName: exec.full_name,
              jobTitle: exec.job_title,
              seniorityRole: mappedPermRole === 'OTHER_IRRELEVANT' ? (exec.seniority_role as SeniorityRole) : mappedPermRole,
              email: topCand,
              deliverability: 'DELIVERABLE',
              linkedinUrl: exec.linkedin_url,
              sourceProvider: 'EMAIL_PERMUTATOR_AISA',
              sourceUrl: exec.source_url || `https://${cleanBrandDomain}`,
              confidenceScore: aisaV.parsed.confidence,
              verificationNotes: aisaV.parsed.note,
            });
            permutedDeliverable++;
            deliverableCount++;
            verifiedNow++;
            if (verifiedNow >= 2) break;
          }
        }
      } else if (!domainCatchAll && aisaKey && !isAisaInBalanceCooldown() && (await canSpendBudget(pool, workspaceId, 0.02))) {
        const mxOk = await checkDomainHasMx(cleanBrandDomain);
        if (mxOk) {
          for (const exec of namedWithoutEmail.rows) {
            if (domainCatchAll || isAisaInBalanceCooldown()) break;
            const result = await inferVerifiedExecutiveEmail(exec.full_name, cleanBrandDomain, {
              hasMx: async () => true,
              preferredPattern: learnedPattern,
              probeEmail: async (candidate) => {
                const aisaMv = await aisaMillionVerifierVerify(pool, workspaceId, aisaKey, candidate);
                return (aisaMv.ok && aisaMv.status) || 'INVALID';
              },
            });
            if (result.status === 'CATCH_ALL') {
              domainCatchAll = true;
              break;
            }
            if (result.status === 'DELIVERABLE' && result.email) {
              usedAisa = true;
              const mappedPermRole = mapTitleToSeniority(exec.job_title);
              await upsertContact(pool, workspaceId, brand.id, {
                fullName: exec.full_name,
                jobTitle: exec.job_title,
                seniorityRole: mappedPermRole === 'OTHER_IRRELEVANT' ? (exec.seniority_role as SeniorityRole) : mappedPermRole,
                email: result.email,
                deliverability: 'DELIVERABLE',
                linkedinUrl: exec.linkedin_url,
                sourceProvider: 'EMAIL_PERMUTATOR_AISA',
                sourceUrl: exec.source_url || `https://${cleanBrandDomain}`,
                confidenceScore: 90,
                verificationNotes: '姓名规律反推 + AIsa MillionVerifier 实测通过',
              });
              permutedDeliverable++;
              deliverableCount++;
              verifiedNow++;
              if (verifiedNow >= 2) break;
            }
          }
        }
      }
    }
  }

  return {
    foundCount,
    deliverableCount,
    usedAisa,
    usedApollo,
    usedIcypeas,
    usedFullEnrich,
    usedProspeo,
    usedHunter,
    secMatched,
    ukChMatched,
    legalHits,
    learnedPattern,
    offSiteHits,
    permutedDeliverable,
  };
}

export interface OpportunityContactVerificationReport {
  brandId: string;
  brandName: string;
  domain: string;
  method: 'AISA_VERIFY' | 'BOUNCEBAN' | 'MILLIONVERIFIER' | 'SMTP_DIRECT' | 'DNS_MX';
  checkedEmails: number;
  deliverable: number;
  catchAll: number;
  mxValid: number;
  invalid: number;
  inferredEmails: number;
  domainCatchAll: boolean;
  learnedPattern: EmailPatternKind | null;
  phone: { raw: string; kind: 'TOLL_FREE_CS' | 'LOCAL_DIRECT' | 'INVALID'; label: string } | null;
  tenureChecks: Record<string, { fullName: string; status: ExecutiveTenureStatus; evidence: string }>;
  summaryText: string;
}

/**
 * One-click battlecard contact verifier:
 * 1) Re-verifies all contact emails (Free direct SMTP -> BounceBan for Catch-All / MillionVerifier -> DNS MX);
 * 2) Learns domain email pattern and attempts safe verified personal email inference for named executives missing emails;
 * 3) Classifies discovered business phone numbers (toll-free CS vs local/direct office line);
 * 4) Cross-checks current-company tenure for top named executives and persists `tenure_status` & `confidence_score`.
 */
export async function verifyOpportunityContacts(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
): Promise<OpportunityContactVerificationReport> {
  await syncSearchRuntimeFromWorkspace(pool, workspaceId);
  const aisaKey = await getAisaApiKey(pool, workspaceId);

  const brandRow = (
    await pool.query<{
      id: string;
      canonical_name: string;
      normalized_domain: string | null;
      metadata: Record<string, unknown> | null;
    }>('SELECT id, canonical_name, normalized_domain, metadata FROM brands WHERE id = $1 AND workspace_id = $2', [
      brandId,
      workspaceId,
    ])
  ).rows[0];
  if (!brandRow) throw new Error('品牌不存在');

  const contacts = (
    await pool.query<{
      id: string;
      full_name: string;
      job_title: string;
      seniority_role: string;
      email: string;
      deliverability: string;
      linkedin_url: string;
      source_url: string;
      tenure_status: string | null;
      verified_at: string | null;
    }>(
      `SELECT id, full_name, job_title, seniority_role, email, deliverability, linkedin_url, source_url, tenure_status, verified_at
       FROM contacts
       WHERE workspace_id = $1 AND brand_id = $2 AND COALESCE(rejected_by_user, FALSE) = FALSE
       ORDER BY created_at ASC`,
      [workspaceId, brandId],
    )
  ).rows;

  const brandDomain = (brandRow.normalized_domain || '').replace(/^www\./i, '').trim().toLowerCase();
  const meta = brandRow.metadata || {};

  let method: OpportunityContactVerificationReport['method'] =
    aisaKey && !isAisaInBalanceCooldown() ? 'AISA_VERIFY' : 'DNS_MX';
  let checkedEmails = 0;
  let deliverable = 0;
  let catchAll = 0;
  let mxValid = 0;
  let invalid = 0;
  let inferredEmails = 0;
  let domainCatchAll = false;
  let brandSmtpMailboxCheckOk = false;

  // 1. Verify contact emails (skip already-DELIVERABLE, already-INVALID, recently-verified <7d, GENERIC_FALLBACK & LIKELY_DEPARTED to prevent re-burning credits)
  const SEVEN_DAYS_MS = 7 * 86_400_000;
  const nowMs = Date.now();
  const emailContacts = contacts.filter((c) => {
    if (!c.email || isCustomerSupportEmail(c.email)) return false;
    if (c.seniority_role === 'GENERIC_FALLBACK' || c.tenure_status === 'LIKELY_DEPARTED') return false;
    if (c.deliverability === 'DELIVERABLE') {
      deliverable++;
      return false;
    }
    if (c.deliverability === 'INVALID') {
      invalid++;
      return false;
    }
    if (c.verified_at) {
      const vMs = Date.parse(c.verified_at);
      if (Number.isFinite(vMs) && nowMs - vMs < SEVEN_DAYS_MS && ['CATCH_ALL', 'MX_VALID'].includes(c.deliverability)) {
        if (c.deliverability === 'CATCH_ALL') catchAll++;
        else mxValid++;
        return false;
      }
    }
    return true;
  });
  const byDomain = new Map<string, typeof emailContacts>();
  for (const c of emailContacts) {
    const dom = c.email.split('@')[1]?.toLowerCase() || '';
    if (!dom) continue;
    if (!byDomain.has(dom)) byDomain.set(dom, []);
    byDomain.get(dom)!.push(c);
  }

  for (const [dom, group] of byDomain.entries()) {
    const smtpRes = await probeDomainEmailsViaSmtp(
      dom,
      group.map((g) => g.email),
    ).catch(() => null);
    if (smtpRes?.smtpReachable && method === 'DNS_MX') method = 'SMTP_DIRECT';
    if (dom === brandDomain && smtpRes) {
      domainCatchAll = smtpRes.isCatchAll;
      brandSmtpMailboxCheckOk = smtpRes.mailboxValidationSupported;
    }

    for (const c of group) {
      checkedEmails++;
      const rawVerdict = smtpRes?.verdicts[c.email.toLowerCase()];
      let st: DeliverabilityStatus = rawVerdict === 'NO_MX' ? 'INVALID' : rawVerdict || 'MX_VALID';
      let note =
        st === 'DELIVERABLE'
          ? '直连 SMTP 250 OK 实测可直达'
          : st === 'CATCH_ALL'
            ? '直连 SMTP 判定 Catch-All'
            : st === 'INVALID'
              ? '直连 SMTP/MX 实测失效'
              : 'DNS MX 有效';
      let conf = st === 'DELIVERABLE' ? 92 : st === 'CATCH_ALL' ? 60 : st === 'INVALID' ? 0 : 65;

      if ((st === 'CATCH_ALL' || st === 'MX_VALID') && aisaKey && !isAisaInBalanceCooldown()) {
        const aisaV = await aisaVerifyEmail(pool, workspaceId, aisaKey, c.email);
        if (aisaV.ok && aisaV.parsed?.status) {
          method = 'AISA_VERIFY';
          st = aisaV.parsed.status;
          note = aisaV.parsed.note;
          conf = aisaV.parsed.confidence;
        } else if (aisaV.reason !== 'INSUFFICIENT_BALANCE' && st === 'MX_VALID') {
          const aisaMv = await aisaMillionVerifierVerify(pool, workspaceId, aisaKey, c.email);
          if (aisaMv.ok && aisaMv.status) {
            method = 'AISA_VERIFY';
            st = aisaMv.status;
            note = `AIsa MillionVerifier: ${aisaMv.status}`;
            conf = aisaMv.status === 'DELIVERABLE' ? 92 : aisaMv.status === 'CATCH_ALL' ? 60 : 0;
          }
        }
        // Escalate unresolved Catch-All decision-maker emails to AIsa Scrubby specialist
        if (
          st === 'CATCH_ALL' &&
          c.seniority_role !== 'OTHER_IRRELEVANT' &&
          !isAisaInBalanceCooldown()
        ) {
          const scrubby = await aisaScrubbyVerifyEmail(pool, workspaceId, aisaKey, c.email);
          if (scrubby.ok && scrubby.parsed?.status && scrubby.parsed.status !== 'CATCH_ALL') {
            method = 'AISA_VERIFY';
            st = scrubby.parsed.status;
            note = scrubby.parsed.note;
            conf = scrubby.parsed.confidence;
          }
        }
      }

      if (st === 'CATCH_ALL' && dom === brandDomain) domainCatchAll = true;
      await pool.query(
        `UPDATE contacts
         SET deliverability = $2,
             confidence_score = CASE WHEN $2 = 'INVALID' THEN 0 ELSE GREATEST(COALESCE(confidence_score, 50), $3) END,
             verification_notes = $4,
             verified_at = NOW()
         WHERE id = $1`,
        [c.id, st, conf, note],
      );
      c.deliverability = st;
      if (st === 'DELIVERABLE') deliverable++;
      else if (st === 'CATCH_ALL') catchAll++;
      else if (st === 'MX_VALID') mxValid++;
      else if (st === 'INVALID') invalid++;
    }
  }

  // If brand domain wasn't probed yet (e.g. only LINKEDIN_ONLY contacts exist), probe domain Catch-All & SMTP capability once
  if (brandDomain && !byDomain.has(brandDomain)) {
    const probe = await probeDomainEmailsViaSmtp(brandDomain, []).catch(() => null);
    if (probe) {
      if (probe.smtpReachable && method === 'DNS_MX') method = 'SMTP_DIRECT';
      domainCatchAll = probe.isCatchAll;
      brandSmtpMailboxCheckOk = probe.mailboxValidationSupported;
    }
  }

  // 2. Learn corporate email naming pattern from valid personal emails
  const learnedPattern = brandDomain
    ? learnDomainEmailPattern(
        contacts
          .filter((c) => c.email && !['INVALID', 'CS_BLOCKED'].includes(c.deliverability))
          .map((c) => ({ fullName: c.full_name, email: c.email })),
        brandDomain,
      )
    : null;

  // 3. Safe verified email inference for named executives missing emails
  const namedMissingEmail = contacts
    .filter(
      (c) =>
        !c.email &&
        ['FOUNDER', 'OPS_SUPPLY_CHAIN', 'SOURCING', 'PRODUCT_DEV', 'BUYER'].includes(c.seniority_role) &&
        c.full_name.trim().split(/\s+/).length >= 2,
    )
    .slice(0, 2);

  if (brandDomain && namedMissingEmail.length > 0) {
    if (!domainCatchAll && brandSmtpMailboxCheckOk) {
      for (const exec of namedMissingEmail) {
        const perms = generateEmailPermutations(exec.full_name, brandDomain, learnedPattern).slice(0, 5);
        if (perms.length === 0) continue;
        const smtpBatch = await probeDomainEmailsViaSmtp(brandDomain, perms).catch(() => null);
        if (!smtpBatch) break;
        if (smtpBatch.isCatchAll) {
          domainCatchAll = true;
          break;
        }
        const hitEmail = perms.find((p) => smtpBatch.verdicts[p] === 'DELIVERABLE');
        if (hitEmail) {
          await upsertContact(pool, workspaceId, brandId, {
            fullName: exec.full_name,
            jobTitle: exec.job_title,
            seniorityRole: exec.seniority_role as SeniorityRole,
            email: hitEmail,
            deliverability: 'DELIVERABLE',
            linkedinUrl: exec.linkedin_url,
            sourceProvider: 'EMAIL_PERMUTATOR_SMTP',
            sourceUrl: exec.source_url || `https://${brandDomain}`,
            confidenceScore: 90,
            verificationNotes: '姓名规律反推 + 直连 SMTP 250 OK 实测通过',
          });
          inferredEmails++;
          deliverable++;
        }
      }
    } else if (aisaKey && !isAisaInBalanceCooldown() && learnedPattern && (await canSpendBudget(pool, workspaceId, 0.02))) {
      for (const exec of namedMissingEmail) {
        if (isAisaInBalanceCooldown()) break;
        const topCand = formatEmailForPattern(exec.full_name, brandDomain, learnedPattern);
        if (!topCand || isCustomerSupportEmail(topCand)) continue;
        const aisaV = await aisaVerifyEmail(pool, workspaceId, aisaKey, topCand);
        if (aisaV.ok && aisaV.parsed?.status === 'DELIVERABLE') {
          method = 'AISA_VERIFY';
          await upsertContact(pool, workspaceId, brandId, {
            fullName: exec.full_name,
            jobTitle: exec.job_title,
            seniorityRole: exec.seniority_role as SeniorityRole,
            email: topCand,
            deliverability: 'DELIVERABLE',
            linkedinUrl: exec.linkedin_url,
            sourceProvider: 'EMAIL_PERMUTATOR_AISA',
            sourceUrl: exec.source_url || `https://${brandDomain}`,
            confidenceScore: aisaV.parsed.confidence,
            verificationNotes: aisaV.parsed.note,
          });
          inferredEmails++;
          deliverable++;
        }
      }
    } else if (!domainCatchAll && aisaKey && !isAisaInBalanceCooldown() && (await canSpendBudget(pool, workspaceId, 0.02))) {
      const mxOk = await checkDomainHasMx(brandDomain);
      if (mxOk) {
        for (const exec of namedMissingEmail) {
          if (domainCatchAll || isAisaInBalanceCooldown()) break;
          const res = await inferVerifiedExecutiveEmail(exec.full_name, brandDomain, {
            hasMx: async () => true,
            preferredPattern: learnedPattern,
            probeEmail: async (cand) => {
              const aisaMv = await aisaMillionVerifierVerify(pool, workspaceId, aisaKey, cand);
              return (aisaMv.ok && aisaMv.status) || 'INVALID';
            },
          });
          if (res.status === 'CATCH_ALL') {
            domainCatchAll = true;
            break;
          }
          if (res.status === 'DELIVERABLE' && res.email) {
            method = 'AISA_VERIFY';
            await upsertContact(pool, workspaceId, brandId, {
              fullName: exec.full_name,
              jobTitle: exec.job_title,
              seniorityRole: exec.seniority_role as SeniorityRole,
              email: res.email,
              deliverability: 'DELIVERABLE',
              linkedinUrl: exec.linkedin_url,
              sourceProvider: 'EMAIL_PERMUTATOR_AISA',
              sourceUrl: exec.source_url || `https://${brandDomain}`,
              confidenceScore: 90,
              verificationNotes: '姓名规律反推 + AIsa MillionVerifier 实测通过',
            });
            inferredEmails++;
            deliverable++;
          }
        }
      }
    }
  }

  // 4. Phone classification (distinguish toll-free CS hotlines from direct/local office numbers)
  const rawPhone = typeof meta.hq_phone === 'string' ? meta.hq_phone.trim() : '';
  const phone = rawPhone ? classifyBusinessPhone(rawPhone) : null;

  // 5. Current-company tenure cross-check for top 2 named key executives & persist directly on `contacts`
  const brandHint = deriveBrandSearchHint(brandRow.canonical_name, brandDomain || null);
  const tenureChecks: OpportunityContactVerificationReport['tenureChecks'] = {};
  const tenureTargets = contacts
    .filter(
      (c) =>
        ['FOUNDER', 'OPS_SUPPLY_CHAIN', 'SOURCING', 'PRODUCT_DEV', 'BUYER'].includes(c.seniority_role) &&
        c.full_name.trim().split(/\s+/).length >= 2 &&
        !/^(founder|executive|wholesale|storefront|operations)/i.test(c.full_name.trim()),
    )
    .slice(0, 2);

  await Promise.all(
    tenureTargets.map(async (exec) => {
      try {
        const hits = await searchSearxng(`"${exec.full_name}" "${brandHint}" linkedin`, 4);
        const evalRes = evaluateExecutiveTenureFromHits(exec.full_name, brandHint, brandDomain || null, hits);
        tenureChecks[exec.id] = { fullName: exec.full_name, ...evalRes };
        if (evalRes.status !== 'UNCONFIRMED') {
          await pool.query(
            `UPDATE contacts
             SET tenure_status = $2,
                 confidence_score = CASE WHEN $2 = 'LIKELY_DEPARTED' THEN LEAST(COALESCE(confidence_score, 50), 20) ELSE GREATEST(COALESCE(confidence_score, 50), 85) END
             WHERE id = $1`,
            [exec.id, evalRes.status],
          );
        }
      } catch {
        // best-effort tenure check
      }
    }),
  );

  const parts: string[] = [];
  const methodLabel =
    method === 'AISA_VERIFY'
      ? 'AIsa 统一核验'
      : method === 'SMTP_DIRECT'
        ? '直连 SMTP 实测'
        : 'DNS MX';
  parts.push(`核验引擎: ${methodLabel}`);
  if (checkedEmails > 0) {
    parts.push(`核验 ${checkedEmails} 个邮箱（${deliverable} 可直达 / ${catchAll} Catch-All / ${mxValid} MX有效 / ${invalid} 失效）`);
  }
  if (inferredEmails > 0) parts.push(`反推并实测打通 ${inferredEmails} 个高管直达邮箱`);
  if (domainCatchAll) parts.push('域名为 Catch-All 全收邮局');
  if (learnedPattern) parts.push(`域名规律 ${learnedPattern}`);
  if (phone) parts.push(`电话归类: ${phone.label}`);
  const activeConfirmed = Object.values(tenureChecks).filter((t) => t.status === 'ACTIVE_CONFIRMED').length;
  const departedCount = Object.values(tenureChecks).filter((t) => t.status === 'LIKELY_DEPARTED').length;
  if (activeConfirmed > 0 || departedCount > 0) {
    parts.push(`高管在职核验: ${activeConfirmed} 确认在职${departedCount > 0 ? ` / ${departedCount} 疑似离职` : ''}`);
  }
  const summaryText = parts.join(' · ');

  await pool.query(
    `UPDATE brands SET
       metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
       updated_at = NOW()
     WHERE id = $1`,
    [
      brandId,
      JSON.stringify({
        contacts_verified_at: new Date().toISOString(),
        contact_verification_method: method,
        contact_verification_summary: summaryText,
        domain_catch_all: domainCatchAll,
        ...(learnedPattern ? { learned_email_pattern: learnedPattern } : {}),
        ...(phone ? { hq_phone_type: phone.kind, hq_phone_label: phone.label } : {}),
        ...(Object.keys(tenureChecks).length > 0 ? { contact_tenure_checks: tenureChecks } : {}),
      }),
    ],
  );

  return {
    brandId,
    brandName: brandRow.canonical_name,
    domain: brandDomain,
    method,
    checkedEmails,
    deliverable,
    catchAll,
    mxValid,
    invalid,
    inferredEmails,
    domainCatchAll,
    learnedPattern,
    phone: phone ? { raw: phone.raw, kind: phone.kind, label: phone.label } : null,
    tenureChecks,
    summaryText,
  };
}
