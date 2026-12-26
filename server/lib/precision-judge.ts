import { getConfig } from '../config.ts';
import { TtlLruCache } from './concurrency.ts';
import type { SeniorityRole } from './entity-gate.ts';
import { extractFirstJsonObject } from './pitch.ts';

const judgeCache = new TtlLruCache<string, Record<string, unknown> | null>(500, 30 * 60_000);
const inflightJudge = new Map<string, Promise<Record<string, unknown> | null>>();

export interface SecMatchAdjudication {
  isSameCompany: boolean;
  confidence: number;
  reason: string;
}

export interface LinkedinCandidateInput {
  id: string;
  fullName: string;
  jobTitle: string;
  snippet: string;
  url: string;
}

export interface LinkedinCandidateVerdict {
  id: string;
  belongsToBrand: boolean;
  isCurrentEmployee: boolean | null;
  role: SeniorityRole;
  confidence: number;
  reason: string;
}

export interface BrandIndustryAdjudication {
  isValidHomecareBuyer: boolean;
  icpHint: 'A1_NATIVE' | 'A2_ADJACENT' | 'B_DISTRIBUTOR' | 'EXCLUDED_GIANT' | 'SELF_MANUFACTURER' | 'REJECTED';
  confidence: number;
  reason: string;
}

const VALID_ROLES = new Set<SeniorityRole>([
  'FOUNDER',
  'OPS_SUPPLY_CHAIN',
  'SOURCING',
  'PRODUCT_DEV',
  'BUYER',
  'WHOLESALE_CHANNEL',
  'GENERIC_FALLBACK',
  'OTHER_IRRELEVANT',
]);

async function callPrecisionModelJson(
  systemPrompt: string,
  userPrompt: string,
  timeoutMs = 14_000,
): Promise<Record<string, unknown> | null> {
  const cfg = getConfig();
  if (!cfg.modelApiKey || !cfg.modelBaseUrl) return null;

  const cacheKey = `${cfg.modelName}::${systemPrompt.slice(0, 64)}::${userPrompt}`;
  const cached = judgeCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const inflight = inflightJudge.get(cacheKey);
  if (inflight) return inflight;

  const isAnthropic =
    cfg.modelBaseUrl.includes('anthropic') ||
    cfg.modelName.toLowerCase().includes('claude') ||
    cfg.modelBaseUrl.endsWith('/v1/messages');
  const url = isAnthropic
    ? cfg.modelBaseUrl.endsWith('/v1/messages')
      ? cfg.modelBaseUrl
      : `${cfg.modelBaseUrl}/v1/messages`
    : cfg.modelBaseUrl.endsWith('/v1')
      ? `${cfg.modelBaseUrl}/chat/completions`
      : cfg.modelBaseUrl.endsWith('/v1/chat/completions') || cfg.modelBaseUrl.endsWith('/chat/completions')
        ? cfg.modelBaseUrl
        : `${cfg.modelBaseUrl}/chat/completions`;

  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (isAnthropic) {
    headers['x-api-key'] = cfg.modelApiKey;
    headers['anthropic-version'] = '2023-06-01';
  } else {
    headers.Authorization = `Bearer ${cfg.modelApiKey}`;
  }

  const sendOnce = async (useJsonMode: boolean): Promise<Record<string, unknown> | null> => {
    const body = isAnthropic
      ? {
          model: cfg.modelName,
          max_tokens: 1400,
          temperature: 0,
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
        }
      : {
          model: cfg.modelName,
          max_tokens: 1600,
          temperature: 0,
          ...(useJsonMode ? { response_format: { type: 'json_object' }, reasoning_effort: 'low' } : {}),
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
        };

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      if (!isAnthropic && useJsonMode && res.status === 400) {
        return sendOnce(false);
      }
      return null;
    }
    const json = (await res.json()) as Record<string, unknown>;
    let textOut = '';
    if (Array.isArray(json.content)) {
      textOut = json.content.map((c: { text?: string }) => c.text || '').join('');
    } else if (Array.isArray(json.choices)) {
      const first = json.choices[0] as { message?: { content?: string } } | undefined;
      textOut = first?.message?.content || '';
    }
    return extractFirstJsonObject(textOut);
  };

  const task = (async () => {
    try {
      const out = await sendOnce(!isAnthropic);
      if (out) judgeCache.set(cacheKey, out);
      return out;
    } catch {
      return null;
    }
  })().finally(() => {
    if (inflightJudge.get(cacheKey) === task) inflightJudge.delete(cacheKey);
  });
  inflightJudge.set(cacheKey, task);
  return task;
}

/**
 * Lightweight AI adjudicator verifying whether an SEC Form D filing genuinely belongs to the target
 * consumer home-care/laundry brand (blocks homonyms like "Safi Analytics", "Love Corn", "Reflection Games").
 * Returns `null` when model gateway is unavailable so callers can gracefully fall back to strict deterministic rules.
 */
export async function adjudicateSecEntityMatch(input: {
  brandName: string;
  domain: string | null;
  hqCountry: string;
  sampleSkus?: string[];
  secEntityName: string;
  secIndustryGroup: string;
  secHqAddress: string;
  secOfficers: string[];
}): Promise<SecMatchAdjudication | null> {
  const systemPrompt =
    'You are a strict corporate entity-resolution auditor for a B2B household-care / laundry OEM intelligence system. Decide whether a US SEC Form D filing is the EXACT same legal operating company as the target consumer home-care/laundry/fragrance brand. Reject software, SaaS, analytics, gaming, food/snacks, theater, healthcare, real estate, investment funds, or foreign brands matched to an unrelated US namesake. When uncertain, answer isSameCompany=false. Output strict JSON only.';

  const userPrompt = JSON.stringify({
    task: 'sec_entity_identity_check',
    target_brand: {
      brand_name: input.brandName,
      domain: input.domain || '',
      hq_country: input.hqCountry,
      sample_skus: (input.sampleSkus || []).slice(0, 4),
    },
    sec_form_d_candidate: {
      entity_name: input.secEntityName,
      industry_group: input.secIndustryGroup || 'Unknown',
      hq_address: input.secHqAddress || '',
      officers: input.secOfficers.slice(0, 4),
    },
    output_schema: {
      isSameCompany: 'boolean',
      confidence: 'integer 0..100',
      reason: 'short string <= 120 chars',
    },
  });

  const parsed = await callPrecisionModelJson(systemPrompt, userPrompt, 12_000);
  if (!parsed || typeof parsed.isSameCompany !== 'boolean') return null;

  return {
    isSameCompany: parsed.isSameCompany,
    confidence: Math.max(0, Math.min(100, Math.round(Number(parsed.confidence) || 0))),
    reason: String(parsed.reason || '').slice(0, 140),
  };
}

/**
 * Batch LinkedIn candidate adjudicator: inspects up to 8 candidate profiles in one fast JSON call,
 * eliminating cross-company homonyms (e.g. "Renax sports wear", "Love Home Healthcare"), departed staff,
 * and non-buyer roles before persisting into `contacts`.
 */
export async function adjudicateLinkedinCandidatesBatch(
  brand: {
    brandName: string;
    domain: string | null;
    hqCountry: string;
    icpSegment?: string;
  },
  candidates: LinkedinCandidateInput[],
): Promise<Map<string, LinkedinCandidateVerdict> | null> {
  if (candidates.length === 0) return new Map();

  const systemPrompt =
    'You are a strict B2B contact-precision auditor for an OEM/ODM laundry & household-care manufacturer. Given a target consumer cleaning/fragrance/retail brand and LinkedIn search hits, decide for EACH candidate: (1) belongsToBrand: true ONLY if this person clearly works at the target brand (NOT a homonym company in editing/proofreading/publishing/media, bakery/bread/beverages/zero-proof drinks, sportswear, home healthcare/nursing, real estate, mortgage, software, consulting, automotive, food, or another country/brand); (2) isCurrentEmployee: false if headline/snippet says Former/Ex/Previously/Past or another current company; (3) role: one of FOUNDER, OPS_SUPPLY_CHAIN, SOURCING, PRODUCT_DEV, BUYER, WHOLESALE_CHANNEL, OTHER_IRRELEVANT (mark engineers, marketers, social media, PR, customer support, HR, recruiters, sales reps, interns, nurses, editors, bakers as OTHER_IRRELEVANT). Output strict JSON only: {"verdicts":[{"id":"...","belongsToBrand":bool,"isCurrentEmployee":bool,"role":"...","confidence":0-100,"reason":"..."}]}.';

  const userPrompt = JSON.stringify({
    target_brand: {
      brand_name: brand.brandName,
      domain: brand.domain || '',
      hq_country: brand.hqCountry,
      icp_segment: brand.icpSegment || 'A1_NATIVE',
    },
    candidates: candidates.slice(0, 8).map((c) => ({
      id: c.id,
      full_name: c.fullName,
      headline: c.jobTitle,
      snippet: c.snippet.slice(0, 260),
      url: c.url,
    })),
  });

  const parsed = await callPrecisionModelJson(systemPrompt, userPrompt, 15_000);
  if (!parsed || !Array.isArray(parsed.verdicts)) return null;

  const out = new Map<string, LinkedinCandidateVerdict>();
  for (const raw of parsed.verdicts as Array<Record<string, unknown>>) {
    const id = String(raw.id || '').trim();
    if (!id) continue;
    const rawRole = String(raw.role || 'OTHER_IRRELEVANT').toUpperCase() as SeniorityRole;
    const role: SeniorityRole = VALID_ROLES.has(rawRole) ? rawRole : 'OTHER_IRRELEVANT';
    out.set(id, {
      id,
      belongsToBrand: raw.belongsToBrand === true,
      isCurrentEmployee: typeof raw.isCurrentEmployee === 'boolean' ? raw.isCurrentEmployee : null,
      role,
      confidence: Math.max(0, Math.min(100, Math.round(Number(raw.confidence) || 0))),
      reason: String(raw.reason || '').slice(0, 140),
    });
  }
  return out;
}

/**
 * Lightweight brand/industry sanity check for ambiguous entities lacking verified storefront SKUs.
 */
export async function adjudicateAmbiguousBrandEntity(input: {
  brandName: string;
  domain: string | null;
  hqCountry: string;
  contextSnippet: string;
}): Promise<BrandIndustryAdjudication | null> {
  const systemPrompt =
    'You are an ICP auditor for a household-care OEM/ODM manufacturer (laundry pods, dishwasher tablets, scent boosters, laundry sheets). Decide whether the candidate is a real consumer home-care/laundry/fragrance/retail-buyer entity, OR should be rejected (generic search phrase, automotive/industrial chemical manufacturer, giant FMCG conglomerate, own-factory giant, unrelated industry). Output strict JSON only.';

  const userPrompt = JSON.stringify({
    brand_name: input.brandName,
    domain: input.domain || '',
    hq_country: input.hqCountry,
    context: input.contextSnippet.slice(0, 400),
    output_schema: {
      isValidHomecareBuyer: 'boolean',
      icpHint: 'A1_NATIVE | A2_ADJACENT | B_DISTRIBUTOR | EXCLUDED_GIANT | SELF_MANUFACTURER | REJECTED',
      confidence: 'integer 0..100',
      reason: 'short string <= 120 chars',
    },
  });

  const parsed = await callPrecisionModelJson(systemPrompt, userPrompt, 12_000);
  if (!parsed || typeof parsed.isValidHomecareBuyer !== 'boolean') return null;

  const validHints = new Set(['A1_NATIVE', 'A2_ADJACENT', 'B_DISTRIBUTOR', 'EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'REJECTED']);
  const hint = String(parsed.icpHint || 'REJECTED').toUpperCase();
  return {
    isValidHomecareBuyer: parsed.isValidHomecareBuyer,
    icpHint: (validHints.has(hint) ? hint : 'REJECTED') as BrandIndustryAdjudication['icpHint'],
    confidence: Math.max(0, Math.min(100, Math.round(Number(parsed.confidence) || 0))),
    reason: String(parsed.reason || '').slice(0, 140),
  };
}
