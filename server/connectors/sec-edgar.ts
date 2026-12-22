import type pg from 'pg';
import { Semaphore } from '../lib/concurrency.ts';
import {
  classifyEmailAddress,
  deriveBrandSearchHint,
  inferCountryFromCcTld,
  type SeniorityRole,
  upsertContact,
  upsertSignal,
} from '../lib/entity-gate.ts';
import { adjudicateSecEntityMatch } from '../lib/precision-judge.ts';
import { searchSearxng } from '../lib/ssrf.ts';

const SEC_USER_AGENT = 'BoteinResearch/2.0 (ops@lancco.com)';
// SEC EDGAR Fair Access limit is 10 req/s; gate to 4 concurrent with 120ms pacing
const secFetchSem = new Semaphore(4);
let lastSecReqAt = 0;

async function paceSecRequest(): Promise<void> {
  const waitMs = Math.max(0, 120 - (Date.now() - lastSecReqAt));
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  lastSecReqAt = Date.now();
}

export interface SecRelatedPerson {
  fullName: string;
  firstName: string;
  lastName: string;
  relationships: string[];
  clarification: string;
  seniorityRole: 'FOUNDER' | 'OPS_SUPPLY_CHAIN' | 'SOURCING' | 'PRODUCT_DEV' | 'OTHER_IRRELEVANT';
  jobTitle: string;
}

export interface SecFormDParsed {
  cik: string;
  entityName: string;
  entityType: string;
  jurisdictionOfInc: string;
  phone: string;
  hqAddress: string;
  industryGroup: string;
  revenueRange: string;
  totalOfferingAmount: number | null;
  totalAmountSold: number | null;
  signerName: string;
  signerTitle: string;
  filingDate: string;
  secFilingUrl: string;
  isInvestorVehicle: boolean;
  relatedPersons: SecRelatedPerson[];
}

export interface ExternalFootprintHit {
  email: string;
  fullName: string;
  jobTitle: string;
  seniorityRole: SeniorityRole;
  sourceUrl: string;
  excerpt: string;
}

export function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/gi, '&')
    .replace(/&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function xmlTag(block: string, tag: string): string {
  const m = block.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'i'));
  return m ? decodeXmlEntities(m[1]) : '';
}

function xmlAllTags(block: string, tag: string): string[] {
  const out: string[] = [];
  const re = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, 'gi');
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) {
    const val = decodeXmlEntities(m[1]);
    if (val) out.push(val);
  }
  return out;
}

/** Detect VC SPVs, feeder funds, and holding partnerships that invest in brands rather than operating them. */
export function isInvestorSpvEntity(entityName: string, entityType: string, industryGroup: string): boolean {
  if (/pooled\s+investment\s+fund|venture\s+capital|other\s+investment|banking\s+and\s+financial/i.test(industryGroup)) return true;
  if (
    /\b(special\s+purpose\s+vehicle|spv|feeder|investors?,?\s+(?:llc|lp|ltd)|ventures?|capital\s+partners|syndicate|fund\s+[ivx0-9]+|co-?invest|opportunities\s+(?:llc|lp))\b/i.test(
      entityName,
    )
  ) {
    return true;
  }
  if (/^20\d{2}\s+/.test(entityName.trim()) && /limited\s+partnership/i.test(entityType)) return true;
  return false;
}

/** Reject SEC Form D filings whose industry group or corporate name clearly belongs to non-CPG sectors. */
export function isOffIndustrySecEntity(entityName: string, industryGroup: string): boolean {
  if (
    /\b(technology|software|computers|biotechnology|pharmaceuticals|health\s*care|hospitals|real\s*estate|reits?|residential|commercial\s*real\s*estate|construction|lodging|banking|insurance|oil\s*and\s*gas|energy|electric\s*utilities|coal\s*mining|mining|telecommunications|airlines|travel|agriculture|restaurants?|pooled\s+investment)\b/i.test(
      industryGroup,
    )
  ) {
    return true;
  }
  if (
    /\b(analytics|games?|gaming|software|tech|technologies|ai\b|robotics|crypto|blockchain|productions?|theater|theatre|films?|studios?|entertainment|music|records|space\b|aerospace|connections|communications|telecom|corn|snacks?|foods?|beverages?|brewing|winery|spirits|coffee|bakery|restaurant|healthcare|medical|therapeutics|pharma|clinic|dental|realty|properties|mortgage|insurance|financial|advisors?|consulting|automotive|motors|logistics|freight|godmother|finish\s+line)\b/i.test(
      entityName,
    )
  ) {
    return true;
  }
  return false;
}

const ALLOWED_CPG_SECOND_TOKENS = new Set([
  'home', 'clean', 'cleaning', 'care', 'soap', 'laundry', 'labs', 'lab', 'goods', 'living',
  'consumer', 'products', 'essentials', 'naturals', 'natural', 'collective', 'scent', 'wash',
  'household', 'green', 'eco', 'earth', 'planet', 'bath', 'body', 'beauty', 'botanicals',
  'botanical', 'apothecary', 'fragrance', 'candle', 'candles', 'sudz', 'suds', 'pods', 'sheets',
]);

function cleanEntityTokens(raw: string): string[] {
  const stripped = decodeXmlEntities(raw)
    .toLowerCase()
    .replace(/\.[a-z]{2,4}$/i, '')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(inc|incorporated|llc|lp|llp|ltd|limited|corp|corporation|co|company|pbc|holdings|group|brands|usa|international|the)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stripped ? stripped.split(' ').filter((w) => w.length >= 2) : [];
}

/** Verify that an SEC issuer entity name actually corresponds to the target brand (strict token & industry guard). */
export function isSecEntityMatchingBrand(entityName: string, targetBrandName: string): boolean {
  if (isOffIndustrySecEntity(entityName, '')) return false;
  const brandTokens = cleanEntityTokens(targetBrandName);
  const entityTokens = cleanEntityTokens(entityName);
  if (brandTokens.length === 0 || entityTokens.length === 0) return false;

  const brandCompact = brandTokens.join('');
  const entityCompact = entityTokens.join('');
  if (brandCompact === entityCompact) return true;
  if (brandCompact.length < 4) return false;

  // For single-token brand names (e.g. "Dropps", "Blueland", "Safi", "Neutral"), ONLY allow exact equality
  // OR a 2-token corporate name whose extra token is an explicit home-care/CPG word (never "Safi Analytics", "Neutral Space", "Reflection Games").
  if (brandTokens.length === 1) {
    if (entityTokens.length !== 2) return false;
    if (entityTokens[0] === brandTokens[0] && ALLOWED_CPG_SECOND_TOKENS.has(entityTokens[1])) return true;
    if (entityTokens[1] === brandTokens[0] && ALLOWED_CPG_SECOND_TOKENS.has(entityTokens[0])) return true;
    return false;
  }

  // All significant brand tokens must appear as exact tokens inside entityTokens, with at most 1 extra descriptive token
  const entitySet = new Set(entityTokens);
  const allMatch = brandTokens.every((t) => entitySet.has(t));
  if (!allMatch || entityTokens.length > brandTokens.length + 1) return false;
  // Ensure any extra token isn't turning it into an unrelated entity (e.g. "Love Home" vs "Home Love 3 LP")
  const extraTokens = entityTokens.filter((t) => !brandTokens.includes(t));
  return extraTokens.every((t) => ALLOWED_CPG_SECOND_TOKENS.has(t) || /^(go|get|my|new|us|na)$/.test(t));
}

/** Parse raw SEC Form D `primary_doc.xml` (not XSLT HTML) into structured company HQ & executive data. */
export function parseSecFormDXml(xml: string, cik: string, secFilingUrl: string): SecFormDParsed | null {
  if (!xml || !/<edgarSubmission/i.test(xml) || !/<primaryIssuer/i.test(xml)) return null;

  const issuerBlock = xmlTag(xml, 'primaryIssuer');
  const entityName = xmlTag(issuerBlock, 'entityName');
  if (!entityName) return null;

  const entityType = xmlTag(issuerBlock, 'entityType');
  const jurisdictionOfInc = xmlTag(issuerBlock, 'jurisdictionOfInc');
  const phone = xmlTag(issuerBlock, 'issuerPhoneNumber');

  const addrBlock = xmlTag(issuerBlock, 'issuerAddress');
  const street1 = xmlTag(addrBlock, 'street1');
  const street2 = xmlTag(addrBlock, 'street2');
  const city = xmlTag(addrBlock, 'city');
  const state = xmlTag(addrBlock, 'stateOrCountry');
  const zip = xmlTag(addrBlock, 'zipCode');
  const hqAddress = [street1, street2, [city, state].filter(Boolean).join(', '), zip]
    .filter(Boolean)
    .join(', ')
    .replace(/\s+,/g, ',');

  const offeringBlock = xmlTag(xml, 'offeringData');
  const industryGroup = xmlTag(offeringBlock, 'industryGroupType');
  const revenueRange = xmlTag(offeringBlock, 'revenueRange');
  const totalOffRaw = xmlTag(offeringBlock, 'totalOfferingAmount');
  const totalSoldRaw = xmlTag(offeringBlock, 'totalAmountSold');
  const totalOfferingAmount = /^\d+$/.test(totalOffRaw) ? Number(totalOffRaw) : null;
  const totalAmountSold = /^\d+$/.test(totalSoldRaw) ? Number(totalSoldRaw) : null;

  const sigBlock = xmlTag(offeringBlock, 'signatureBlock');
  const signerName = xmlTag(sigBlock, 'nameOfSigner');
  const signerTitle = xmlTag(sigBlock, 'signatureTitle');
  const filingDate = xmlTag(sigBlock, 'signatureDate');

  const isInvestorVehicle = isInvestorSpvEntity(entityName, entityType, industryGroup);

  const relatedBlock = xmlTag(xml, 'relatedPersonsList');
  const personBlocks = xmlAllTags(relatedBlock, 'relatedPersonInfo');
  const signerNorm = signerName.toLowerCase().trim();

  const relatedPersons: SecRelatedPerson[] = [];
  for (const pb of personBlocks) {
    const firstName = xmlTag(pb, 'firstName');
    const middleName = xmlTag(pb, 'middleName');
    const lastName = xmlTag(pb, 'lastName');
    const fullName = [firstName, middleName, lastName].filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    if (!fullName) continue;

    const relationships = xmlAllTags(pb, 'relationship');
    const clarification = xmlTag(pb, 'relationshipClarification');
    const isSigner = Boolean(signerNorm && fullName.toLowerCase() === signerNorm);

    const roleTitles: string[] = [];
    if (isSigner && signerTitle) roleTitles.push(signerTitle);
    for (const rel of relationships) {
      if (!roleTitles.some((t) => t.toLowerCase() === rel.toLowerCase())) roleTitles.push(rel);
    }
    if (clarification && !/^(none|n\/a)$/i.test(clarification)) {
      roleTitles.push(clarification);
    }

    const jobTitle = roleTitles.join(' · ') || 'Executive Officer';
    const isFounderOrExec =
      isSigner ||
      /founder|ceo|chief executive|president|executive officer/i.test(jobTitle);
    const isOps = /coo|operations|supply chain|manufacturing|sourcing|procurement/i.test(jobTitle);
    const isPureOutsideDirector =
      !isFounderOrExec && !isOps && /\b(director|promoter)\b/i.test(jobTitle) && !/executive|officer|managing/i.test(jobTitle);

    relatedPersons.push({
      fullName,
      firstName,
      lastName,
      relationships,
      clarification,
      seniorityRole: isOps
        ? 'OPS_SUPPLY_CHAIN'
        : isFounderOrExec
          ? 'FOUNDER'
          : isPureOutsideDirector
            ? 'OTHER_IRRELEVANT'
            : 'OPS_SUPPLY_CHAIN',
      jobTitle,
    });
  }

  // Ensure signer is included if somehow missing from relatedPersonsList
  if (
    signerName &&
    !/[\/]/.test(signerName) &&
    !relatedPersons.some((p) => p.fullName.toLowerCase() === signerName.toLowerCase())
  ) {
    const parts = signerName.split(/\s+/);
    relatedPersons.unshift({
      fullName: signerName,
      firstName: parts[0] || signerName,
      lastName: parts.slice(1).join(' '),
      relationships: ['Authorized Signer'],
      clarification: '',
      seniorityRole: 'FOUNDER',
      jobTitle: signerTitle || 'Authorized Officer',
    });
  }

  return {
    cik: cik.replace(/^CIK/i, '').padStart(10, '0'),
    entityName,
    entityType,
    jurisdictionOfInc,
    phone,
    hqAddress,
    industryGroup,
    revenueRange,
    totalOfferingAmount,
    totalAmountSold,
    signerName,
    signerTitle,
    filingDate,
    secFilingUrl,
    isInvestorVehicle,
    relatedPersons,
  };
}

async function fetchSecJson<T>(url: string): Promise<T | null> {
  return secFetchSem.run(async () => {
    await paceSecRequest();
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': SEC_USER_AGENT,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) return null;
      return (await res.json()) as T;
    } catch {
      return null;
    }
  });
}

async function fetchSecText(url: string): Promise<string> {
  return secFetchSem.run(async () => {
    await paceSecRequest();
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': SEC_USER_AGENT,
          Accept: 'application/xml, text/xml, text/plain',
        },
        signal: AbortSignal.timeout(12_000),
      });
      if (!res.ok) return '';
      return await res.text();
    } catch {
      return '';
    }
  });
}

/** Look up free US government SEC Form D disclosures for HQ address, direct phone, and officers. */
export async function lookupSecFormDForBrand(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  brandName: string,
  hints: { domain?: string | null; aliases?: string[]; hqCountry?: string | null; sampleSkus?: string[] } = {},
): Promise<{
  matched: boolean;
  cik: string;
  entityName: string;
  hqAddress: string;
  hqPhone: string;
  secFilingUrl: string;
  officersUpserted: number;
}> {
  const emptyRes = { matched: false, cik: '', entityName: '', hqAddress: '', hqPhone: '', secFilingUrl: '', officersUpserted: 0 };

  // Hard US jurisdiction gate: never match foreign brands (e.g. UAE Safi, Norway Neutral, SG Kapsa) to US SEC filings
  const hqCc = String(hints.hqCountry || '').toUpperCase().trim();
  if (hqCc && hqCc !== 'US') {
    return emptyRes;
  }
  const domCc = inferCountryFromCcTld(hints.domain);
  if (domCc && domCc !== 'US') {
    return emptyRes;
  }

  const domainStem = (hints.domain || '')
    .replace(/^www\./i, '')
    .split('.')[0]
    ?.replace(/[-_]+/g, ' ')
    .trim();

  const rawCandidates = [brandName, ...(hints.aliases || []), domainStem || ''];
  const searchNames: string[] = [];
  for (const cand of rawCandidates) {
    const clean = cand
      .replace(/\.[a-z]{2,4}$/i, '')
      .replace(/[^a-z0-9\s&'-]/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (clean.length >= 4 && !searchNames.some((s) => s.toLowerCase() === clean.toLowerCase())) {
      searchNames.push(clean);
    }
  }

  if (searchNames.length === 0) {
    return emptyRes;
  }

  const candidateCiks: Array<{ cik: string; matchedQuery: string }> = [];

  for (const cleanBrand of searchNames.slice(0, 4)) {
    // 1. Official SEC entity autocomplete search (fast & exact)
    const keysTyped = await fetchSecJson<{
      hits?: { hits?: Array<{ _id?: string; _source?: { entity?: string } }> };
    }>(`https://efts.sec.gov/LATEST/search-index?keysTyped=${encodeURIComponent(cleanBrand)}`);

    for (const hit of keysTyped?.hits?.hits || []) {
      const cik = String(hit._id || '').trim();
      const entName = String(hit._source?.entity || '');
      if (
        cik &&
        entName &&
        !isInvestorSpvEntity(entName, '', '') &&
        isSecEntityMatchingBrand(entName, cleanBrand) &&
        !candidateCiks.some((c) => c.cik === cik)
      ) {
        candidateCiks.push({ cik, matchedQuery: cleanBrand });
      }
    }

    // 2. Fallback: Form D full-text query if entity autocomplete missed an LLC variant
    if (candidateCiks.length === 0) {
      const formSearch = await fetchSecJson<{
        hits?: { hits?: Array<{ _source?: { ciks?: string[]; display_names?: string[] } }> };
      }>(`https://efts.sec.gov/LATEST/search-index?q=${encodeURIComponent(`"${cleanBrand}"`)}&forms=D`);

      for (const hit of formSearch?.hits?.hits || []) {
        const display = (hit._source?.display_names || []).join(' ');
        if (isInvestorSpvEntity(display, '', '')) continue;
        for (const cik of hit._source?.ciks || []) {
          if (cik && !candidateCiks.some((c) => c.cik === cik)) {
            candidateCiks.push({ cik, matchedQuery: cleanBrand });
          }
        }
        if (candidateCiks.length >= 3) break;
      }
    }

    if (candidateCiks.length > 0) break;
  }

  for (const { cik: rawCik } of candidateCiks.slice(0, 3)) {
    const cik10 = rawCik.replace(/^CIK/i, '').padStart(10, '0');
    const cikNum = String(Number(cik10));
    const sub = await fetchSecJson<{
      name?: string;
      filings?: {
        recent?: {
          form?: string[];
          accessionNumber?: string[];
          primaryDocument?: string[];
        };
      };
    }>(`https://data.sec.gov/submissions/CIK${cik10}.json`);

    if (!sub?.filings?.recent?.form) continue;
    const forms = sub.filings.recent.form;
    const accs = sub.filings.recent.accessionNumber || [];
    const docs = sub.filings.recent.primaryDocument || [];
    const idx = forms.findIndex((f) => f === 'D' || f === 'D/A');
    if (idx < 0) continue;

    const accClean = String(accs[idx] || '').replace(/-/g, '');
    const docClean = String(docs[idx] || 'primary_doc.xml').replace(/^xsl[^/]+\//i, '');
    if (!accClean) continue;

    const xmlUrl = `https://www.sec.gov/Archives/edgar/data/${cikNum}/${accClean}/${docClean}`;
    const xml = await fetchSecText(xmlUrl);
    const parsed = parseSecFormDXml(xml, cik10, xmlUrl);
    if (!parsed) continue;
    const matchedAnyQuery = searchNames.some((q) => isSecEntityMatchingBrand(parsed.entityName, q));
    if (parsed.isInvestorVehicle || isOffIndustrySecEntity(parsed.entityName, parsed.industryGroup) || !matchedAnyQuery) continue;

    // Skip stale Form D filings older than 8 years (officers & HQ are likely obsolete)
    if (parsed.filingDate) {
      const filingTs = Date.parse(parsed.filingDate);
      if (Number.isFinite(filingTs) && Date.now() - filingTs > 8 * 365 * 86_400_000) {
        continue;
      }
    }

    // AI identity adjudication for single-word or non-exact matches when LLM is configured
    const isExactCompactMatch = searchNames.some(
      (q) => cleanEntityTokens(q).join('') === cleanEntityTokens(parsed.entityName).join('') && cleanEntityTokens(q).length >= 2,
    );
    const isSingleWordAmbiguous = cleanEntityTokens(brandName).length === 1 && !isExactCompactMatch;
    if (!isExactCompactMatch) {
      const verdict = await adjudicateSecEntityMatch({
        brandName,
        domain: hints.domain || null,
        hqCountry: hqCc || 'US',
        sampleSkus: hints.sampleSkus,
        secEntityName: parsed.entityName,
        secIndustryGroup: parsed.industryGroup,
        secHqAddress: parsed.hqAddress,
        secOfficers: parsed.relatedPersons.map((p) => `${p.fullName} (${p.jobTitle})`),
      });
      if (verdict && (!verdict.isSameCompany || verdict.confidence < 75)) {
        continue;
      }
      // Fail closed on ambiguous 1-word homonyms when LLM is unavailable unless SEC entity explicitly names a CPG qualifier
      if (!verdict && isSingleWordAmbiguous) {
        const entityTokens = cleanEntityTokens(parsed.entityName);
        const hasCpgQualifier = entityTokens.some((t) => ALLOWED_CPG_SECOND_TOKENS.has(t));
        if (!hasCpgQualifier) continue;
      }
    }

    // Persist HQ shipping label metadata & SEC filing link on brands row
    const metaPatch = {
      sec_cik: parsed.cik,
      sec_entity_name: parsed.entityName,
      sec_filing_url: parsed.secFilingUrl,
      hq_address: parsed.hqAddress,
      hq_phone: parsed.phone,
      sec_revenue_range: parsed.revenueRange || '',
      sec_total_sold_usd: parsed.totalAmountSold,
      sec_filing_date: parsed.filingDate,
    };

    // Estimate rough headcount band from SEC funding / revenue range when still unset on brand
    const estHeadcountFromSec =
      parsed.totalAmountSold && parsed.totalAmountSold >= 20_000_000
        ? 85
        : parsed.totalAmountSold && parsed.totalAmountSold >= 5_000_000
          ? 40
          : parsed.totalAmountSold && parsed.totalAmountSold >= 1_000_000
            ? 18
            : null;

    await pool.query(
      `UPDATE brands SET
         metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
         estimated_headcount = COALESCE(estimated_headcount, $3),
         updated_at = NOW()
       WHERE id = $1`,
      [brandId, JSON.stringify(metaPatch), estHeadcountFromSec],
    );

    // Prioritize Executive Officers / Signer before general Directors; exclude pure outside VC Directors/Promoters
    const operationalOfficers = parsed.relatedPersons.filter((p) => p.seniorityRole !== 'OTHER_IRRELEVANT');
    const sortedOfficers = [...(operationalOfficers.length ? operationalOfficers : parsed.relatedPersons)].sort((a, b) => {
      const aExec = /CEO|Chief Executive|Executive Officer|President|Founder/i.test(a.jobTitle) ? 0 : 1;
      const bExec = /CEO|Chief Executive|Executive Officer|President|Founder/i.test(b.jobTitle) ? 0 : 1;
      return aExec - bExec;
    });

    let officersUpserted = 0;
    for (const officer of sortedOfficers.slice(0, 4)) {
      await upsertContact(pool, workspaceId, brandId, {
        fullName: officer.fullName,
        jobTitle: `${officer.jobTitle} (SEC Form D)`,
        seniorityRole: officer.seniorityRole,
        email: '',
        deliverability: 'UNCHECKED',
        linkedinUrl: '',
        sourceProvider: 'SEC_EDGAR_FORM_D',
        sourceUrl: parsed.secFilingUrl,
        confidenceScore: officer.seniorityRole === 'OTHER_IRRELEVANT' ? 40 : 80,
        verificationNotes: `SEC Form D 备案高管 (${parsed.entityName} · ${parsed.filingDate || '已备案'})`,
      });
      officersUpserted++;
    }

    const officerSummary = sortedOfficers
      .slice(0, 3)
      .map((o) => `${o.fullName} (${o.jobTitle})`)
      .join('；');

    await upsertSignal(pool, workspaceId, brandId, {
      signalType: 'SEC_FORM_D_EXECUTIVE',
      trustTier: 'STRUCTURED_FACT',
      severityScore: 20,
      sampleSize: Math.max(1, sortedOfficers.length),
      headline: `SEC Form D 政府备案：${parsed.entityName}${parsed.hqAddress ? ' 实体寄样总部与高管名录已核实' : ' 高管名录已核实'}`,
      summary: `法定主体「${parsed.entityName}」(CIK ${parsed.cik}) 在美国证监会 SEC Form D 披露${
        parsed.hqAddress ? `实体总部地址 ${parsed.hqAddress}` : ''
      }${parsed.phone ? ` · 直拨电话 ${parsed.phone}` : ''}${
        parsed.totalAmountSold ? ` · 已募资 $${parsed.totalAmountSold.toLocaleString('en-US')}` : ''
      }；高管：${officerSummary || '见原件'}。`,
      verbatimQuotes: [
        {
          quote: `Entity: ${parsed.entityName} | Address: ${parsed.hqAddress || 'N/A'} | Phone: ${parsed.phone || 'N/A'} | Signer: ${parsed.signerName || 'N/A'} (${parsed.signerTitle || 'Officer'})`,
          url: parsed.secFilingUrl,
        },
        ...sortedOfficers.slice(0, 2).map((o) => ({
          quote: `<relatedPersonInfo> ${o.fullName} — ${o.jobTitle}`,
          url: parsed.secFilingUrl,
        })),
      ],
      sourceConnectorType: 'SEC_EDGAR_FORM_D',
      sourceUrl: parsed.secFilingUrl,
      dedupKey: `sec_form_d_${parsed.cik}`,
    });

    return {
      matched: true,
      cik: parsed.cik,
      entityName: parsed.entityName,
      hqAddress: parsed.hqAddress,
      hqPhone: parsed.phone,
      secFilingUrl: parsed.secFilingUrl,
      officersUpserted,
    };
  }

  return { matched: false, cik: '', entityName: '', hqAddress: '', hqPhone: '', secFilingUrl: '', officersUpserted: 0 };
}

const EMAIL_FORMAT_DIRECTORY_HOST_RE =
  /(?:rocketreach\.co|signalhire\.com|zoominfo\.com|contactout\.com|leadiq\.com|lusha\.com|hunter\.io|snov\.io|skymem\.info|email-format\.com|apollo\.io|adapt\.io|kaspr\.io|getprospect\.com|aeroleads\.com|findemails\.com)/i;

/** Pure extractor: parse real off-storefront corporate emails & executive mentions from PR/Social/Podcast search snippets. */
export function extractOffsiteEmailsAndNames(
  results: Array<{ title: string; url: string; content: string }>,
  domain: string,
  isBlockedLocalPart: (email: string) => boolean,
): ExternalFootprintHit[] {
  const cleanDomain = domain.replace(/^www\./i, '').toLowerCase();
  if (!cleanDomain) return [];
  const escapedDomain = cleanDomain.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const emailRe = new RegExp(`[a-z0-9._%+-]+@${escapedDomain}\\b`, 'gi');

  const hits: ExternalFootprintHit[] = [];
  const seenEmails = new Set<string>();
  const seenNames = new Set<string>();

  for (const r of results) {
    const combined = `${r.title} ${r.content}`;
    const isFormatAggregator = EMAIL_FORMAT_DIRECTORY_HOST_RE.test(r.url || '') || /\bemail\s+format\b/i.test(r.title || '');
    const emails = isFormatAggregator ? [] : combined.match(emailRe) || [];

    for (const rawEmail of emails) {
      const email = rawEmail.toLowerCase();
      if (seenEmails.has(email) || isBlockedLocalPart(email)) continue;
      const cls = classifyEmailAddress(email, cleanDomain);
      if (!cls.accepted || cls.blocked) continue;
      seenEmails.add(email);

      const local = email.split('@')[0] || '';
      const guessedName =
        cls.role === 'WHOLESALE_CHANNEL'
          ? 'Wholesale / Partnerships (Off-Site)'
          : cls.role === 'GENERIC_FALLBACK'
            ? 'Storefront Contact (Off-Site)'
            : cls.role === 'FOUNDER'
              ? 'Founder Inbox (Off-Site)'
              : local.includes('.')
                ? local
                    .split('.')
                    .filter((p) => p.length >= 2)
                    .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
                    .join(' ')
                : 'Operations / Corporate Contact';

      hits.push({
        email,
        fullName: guessedName || 'Business Contact',
        jobTitle: `${cls.label} (Off-Site)`,
        seniorityRole: cls.role,
        sourceUrl: r.url,
        excerpt: combined.slice(0, 220),
      });
    }

    // Extract clear PR Newswire / Business Wire / Interview quoted executives ONLY when snippet mentions the brand's domain stem
    const domStem = cleanDomain.split('.')[0]?.replace(/[^a-z0-9]/g, '') || '';
    const snippetCompact = combined.toLowerCase().replace(/[^a-z0-9]/g, '');
    const snippetMentionsBrand = domStem.length >= 3 && snippetCompact.includes(domStem);
    if (!snippetMentionsBrand) continue;

    const titleRoleMatches = [
      ...combined.matchAll(
        /\b([A-Z][a-z]{1,15}\s+[A-Z][a-z]{1,18}),\s+(Co-?Founder(?:\s+and\s+(?:CEO|COO|President))?|Founder(?:\s+and\s+CEO)?|Chief\s+(?:Executive|Operating|Supply\s+Chain)\s+Officer|CEO|COO|VP\s+of\s+(?:Operations|Supply\s+Chain|Product))\b/g,
      ),
    ];

    for (const m of titleRoleMatches) {
      const fullName = m[1].trim();
      const jobTitle = m[2].trim();
      const normName = fullName.toLowerCase();
      if (seenNames.has(normName)) continue;
      if (/^(New York|Los Angeles|United States|North America|San Francisco|Read More|Press Release)$/i.test(fullName)) {
        continue;
      }
      seenNames.add(normName);

      hits.push({
        email: '',
        fullName,
        jobTitle: `${jobTitle} (PR/Podcast)`,
        seniorityRole: /founder|ceo|president/i.test(jobTitle) ? 'FOUNDER' : 'OPS_SUPPLY_CHAIN',
        sourceUrl: r.url,
        excerpt: combined.slice(0, 220),
      });
    }
  }

  return hits;
}

/** Paced off-storefront SearXNG scan catching founder interviews, PR wires, podcast bios, and leaked @domain emails. */
export async function discoverExternalPrSocialContacts(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  brandName: string,
  domain: string | null,
  isBlockedLocalPart: (email: string) => boolean,
): Promise<{ hitsCount: number; contactsUpserted: number }> {
  const cleanDomain = (domain || '').replace(/^www\./i, '').toLowerCase();
  if (!cleanDomain) return { hitsCount: 0, contactsUpserted: 0 };

  const cleanBrand = deriveBrandSearchHint(brandName, cleanDomain).replace(/"/g, '').trim();
  const [emailResults, prResults] = await Promise.all([
    searchSearxng(`"${cleanBrand}" "@${cleanDomain}"`, 6),
    searchSearxng(`"${cleanBrand}" ("PR Newswire" OR "Business Wire" OR "Co-Founder" OR "Supply Chain") -site:${cleanDomain}`, 5),
  ]);

  const combined = [...emailResults, ...prResults];
  const extracted = extractOffsiteEmailsAndNames(combined, cleanDomain, isBlockedLocalPart);

  let contactsUpserted = 0;
  for (const hit of extracted.slice(0, 5)) {
    await upsertContact(pool, workspaceId, brandId, {
      fullName: hit.fullName,
      jobTitle: hit.jobTitle,
      seniorityRole: hit.seniorityRole,
      email: hit.email,
      deliverability: 'UNCHECKED',
      linkedinUrl: '',
      sourceProvider: 'EXTERNAL_PR_SOCIAL',
      sourceUrl: hit.sourceUrl,
    });
    contactsUpserted++;
  }

  return { hitsCount: extracted.length, contactsUpserted };
}
