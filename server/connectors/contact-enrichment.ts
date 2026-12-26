import { resolveMx } from 'node:dns/promises';
import net from 'node:net';
import type pg from 'pg';
import { detectBlockedOrThinHtml, isBrowserFetchEnabled, safeBrowserRender } from '../lib/browser-fetch.ts';
import { withTimeout } from '../lib/concurrency.ts';
import { classifyEmailAddress, normalizeCompanyName, type SeniorityRole, upsertContact } from '../lib/entity-gate.ts';
import { extractHtmlMetadata, htmlToText, safePublicFetch } from '../lib/ssrf.ts';

export type EmailPatternKind = 'first' | 'first.last' | 'f.last' | 'flast' | 'firstl' | 'last';

export interface LegalTeamContactCandidate {
  fullName: string;
  jobTitle: string;
  seniorityRole: SeniorityRole;
  email: string;
  linkedinUrl: string;
  sourceUrl: string;
}

export interface LegalTeamExtractionResult {
  contacts: LegalTeamContactCandidate[];
  phones: string[];
}

const GENERIC_NON_PERSON_EMAIL_RE =
  /^(support|help|helpdesk|care|customercare|cs|service|customerservice|returns|orders|billing|noreply|no-reply|privacy|legal|dmca|recipient|info|hello|hi|contact|sales|team|press|media|pr|marketing|wholesale|partnerships|orders|shop|store|admin|office|mail|kontakt|datenschutz|kundenservice)$/i;

/** Decode Cloudflare `/cdn-cgi/l/email-protection#...` or `data-cfemail="..."` XOR-obfuscated public emails. */
export function decodeCloudflareEmail(hex: string): string {
  const clean = String(hex || '').trim();
  if (!/^[0-9a-f]{6,}$/i.test(clean) || clean.length % 2 !== 0) return '';
  const key = parseInt(clean.slice(0, 2), 16);
  let out = '';
  for (let i = 2; i < clean.length; i += 2) {
    out += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16) ^ key);
  }
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(out) ? out.toLowerCase() : '';
}

function isPlausiblePersonName(raw: string): boolean {
  const clean = raw.replace(/\s+/g, ' ').trim();
  if (clean.length < 4 || clean.length > 52) return false;
  const parts = clean.split(' ');
  if (parts.length < 2 || parts.length > 4) return false;
  if (
    /\b(gmbh|ug|ag|inc|llc|ltd|limited|corp|company|co\.?|sarl|sas|bv|ab|as|oy|store|shop|brand|cleaning|laundry|detergent|privacy|policy|terms|copyright|rights|reserved|support|service|customer|contact|address|street|road|avenue|germany|deutschland|france|sweden|united|kingdom|states|email|phone|register|court|amtsgericht|handelsregister|vat|ust|id|meet|the|our|about|team|story|founders?|who|why|from|with|your|read|more|learn|click|here|home)\b/i.test(
      clean,
    )
  ) {
    return false;
  }
  return parts.every((p) => /^[A-ZÄÖÜÉÈÊÀÁÂÎÏÔÙÛÇÅØÆŁŚŻŹĆŃ][a-zA-Zäöüßéèêàáâîïôùûçåøæłśżźćń'-]{1,22}\.?$/.test(p));
}

function extractNameFromPersonalEmail(email: string): string {
  const local = email.split('@')[0]?.toLowerCase() || '';
  if (!local || GENERIC_NON_PERSON_EMAIL_RE.test(local)) return '';
  if (local.includes('.')) {
    const parts = local.split('.').filter((p) => /^[a-z]{2,18}$/.test(p));
    if (parts.length >= 2) {
      return parts
        .slice(0, 2)
        .map((p) => p.charAt(0).toUpperCase() + p.slice(1))
        .join(' ');
    }
  }
  return '';
}

/**
 * Pure extractor pulling statutory directors/founders, direct corporate emails (including Cloudflare
 * `data-cfemail` & `[at]` obfuscated emails), LinkedIn `/in/` profiles, and public business phones
 * from legal pages (`/impressum`, `/mentions-legales`, `/policies/privacy-policy`) and `/team` pages.
 */
export function parseLegalAndTeamContacts(
  html: string,
  text: string,
  domain: string,
  pageUrl: string,
): LegalTeamExtractionResult {
  const cleanDom = domain.replace(/^www\./i, '').toLowerCase();
  const plainText = text || htmlToText(html);
  const emailSet = new Set<string>();

  // 1. Standard emails in HTML & visible text (decode JSON unicode escapes like `\u003e` first to avoid `u003eprivacy@...`)
  const decodedSource = `${html}\n${plainText}`.replace(/\\u00[0-9a-f]{2}/gi, ' ').replace(/&#x?[0-9a-f]+;/gi, ' ');
  for (const m of decodedSource.matchAll(/\b([a-zA-Z0-9._%+-]{1,64}@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,12})\b/g)) {
    const candidate = m[1].toLowerCase();
    if (/^(?:u00|x3[ce]|20|3c|3e)/i.test(candidate)) continue;
    emailSet.add(candidate);
  }

  // 2. Cloudflare-encoded public emails (`data-cfemail` / `/cdn-cgi/l/email-protection#...`)
  for (const m of html.matchAll(/(?:data-cfemail=["']|email-protection#)([0-9a-f]{6,})/gi)) {
    const decoded = decodeCloudflareEmail(m[1]);
    if (decoded) emailSet.add(decoded);
  }

  // 3. Human-obfuscated emails (`name [at] domain [dot] com` / `name (at) domain.com`)
  for (const m of plainText.matchAll(/\b([a-zA-Z0-9._%+-]{2,40})\s*(?:\[at\]|\(at\)|\sat\s)\s*([a-zA-Z0-9.-]{2,50})\s*(?:\[dot\]|\(dot\)|\.)\s*([a-zA-Z]{2,10})\b/gi)) {
    emailSet.add(`${m[1]}@${m[2]}.${m[3]}`.toLowerCase());
  }

  // 4. Statutory executive / founder names (DE Impressum, FR Mentions Légales, EN/Nordic About/Team)
  const namedPeople: Array<{ fullName: string; jobTitle: string; seniorityRole: SeniorityRole }> = [];
  const seenNames = new Set<string>();
  const addPerson = (rawName: string, jobTitle: string, seniorityRole: SeniorityRole) => {
    const cleaned = rawName.replace(/\s+/g, ' ').trim();
    if (!isPlausiblePersonName(cleaned)) return;
    const key = cleaned.toLowerCase();
    if (seenNames.has(key)) return;
    seenNames.add(key);
    namedPeople.push({ fullName: cleaned, jobTitle, seniorityRole });
  };

  const nonNameWordLookahead =
    '(?!(?:Telefon|Tel|Phone|Email|E-?Mail|Fax|Adresse|Address|Handelsregister|Registergericht|Amtsgericht|Kontakt|Contact|Sitz|T[ée]l|Si[èe]ge|Web|Internet|Alternative|Ust|Vat|GmbH|Ltd|Inc|LLC)\\b)';
  const deWord = `${nonNameWordLookahead}[A-ZÄÖÜ][a-zäöüß'-]+`;
  const frWord = `${nonNameWordLookahead}[A-ZÉÈÊÀÂÇ][a-zéèêàâîïôùûç'-]+`;
  const enWord = `${nonNameWordLookahead}[A-Z][a-zA-Z'-]+`;

  const titlePatterns: Array<{ re: RegExp; title: string; role: SeniorityRole }> = [
    {
      re: new RegExp(`(?:Geschäftsführer(?:in)?|Vertreten\\s+durch|Inhaber(?:in)?|Vorstand)\\s*:?\\s*(${deWord}(?:\\s+${deWord}){1,2})`, 'g'),
      title: 'Managing Director (Impressum)',
      role: 'FOUNDER',
    },
    {
      re: new RegExp(`(?:Directeur\\s+de\\s+(?:la\\s+)?publication|Gérant|Président|Représentant\\s+légal)\\s*:?\\s*(${frWord}(?:\\s+${frWord}){1,2})`, 'g'),
      title: 'Managing Director (Mentions Légales)',
      role: 'FOUNDER',
    },
    {
      re: new RegExp(`(?:Co-?Founder|Founder|CEO|Chief\\s+Executive\\s+Officer|Managing\\s+Director|Owner|President)\\s*(?:&amp;|&|\\/|\\s+and\\s+)?(?:CEO|Co-?Founder|Founder|President)?\\s*[:\\-–—]\\s*(${enWord}(?:\\s+${enWord}){1,2})`, 'g'),
      title: 'Founder / CEO',
      role: 'FOUNDER',
    },
    {
      re: new RegExp(`(${enWord}(?:\\s+${enWord}){1,2})\\s*[,–—-]\\s*(?:Co-?Founder|Founder|CEO|Chief\\s+Executive|Managing\\s+Director|VP\\s+of\\s+Operations|Head\\s+of\\s+Supply\\s+Chain|Director\\s+of\\s+Operations)`, 'g'),
      title: 'Founder / Executive',
      role: 'FOUNDER',
    },
    {
      re: new RegExp(`(?:Head\\s+of\\s+Supply\\s+Chain|VP\\s+(?:of\\s+)?(?:Operations|Supply\\s+Chain)|Director\\s+of\\s+(?:Sourcing|Procurement|Operations|Supply\\s+Chain)|Procurement\\s+Manager)\\s*[:\\-–—]\\s*(${enWord}(?:\\s+${enWord}){1,2})`, 'g'),
      title: 'Supply Chain / Operations Lead',
      role: 'OPS_SUPPLY_CHAIN',
    },
  ];

  for (const tp of titlePatterns) {
    for (const m of plainText.matchAll(tp.re)) {
      if (m[1]) addPerson(m[1], tp.title, tp.role);
    }
  }

  // 5. Public business phone numbers on statutory/contact pages (exclude privacy-policy regulator hotlines like OAIC 1300 363 992)
  const REGULATOR_PHONE_DIGITS = new Set([
    '1300363992', // Australian OAIC privacy enquiries line
    '61299424099', // Australian OAIC international line
    '03031231113', // UK ICO privacy helpline
    '8773824357', // US FTC consumer helpline
    '18773824357',
    '8009525225', // California Dept of Consumer Affairs / AG
    '18009525225',
    '8003321088', // FDA MedWatch
    '18003321088',
  ]);
  const phones: string[] = [];
  for (const m of plainText.matchAll(/(?:Tel(?:efon)?\.?|Phone|Telefonnummer|Tél\.?|Call)\s*:?\s*(\+?\d[\d\s().-]{7,20}\d)/gi)) {
    const cleanPhone = m[1].replace(/\s+/g, ' ').trim();
    const digits = cleanPhone.replace(/\D/g, '');
    if (digits.length < 8 || digits.length > 15) continue;
    if (REGULATOR_PHONE_DIGITS.has(digits)) continue;
    const ctxStart = Math.max(0, (m.index ?? 0) - 140);
    const ctxEnd = Math.min(plainText.length, (m.index ?? 0) + m[0].length + 80);
    const ctx = plainText.slice(ctxStart, ctxEnd);
    if (/\b(oaic|australian information commissioner|information commissioner|ico\.org|ftc\.gov|attorney general|supervisory authority|data protection authority|privacy complaint|department of consumer affairs|better business bureau)\b/i.test(ctx)) {
      continue;
    }
    if (!phones.includes(cleanPhone)) {
      phones.push(cleanPhone);
    }
  }

  // 6. Match discovered emails to named people (or emit verified corporate personal emails)
  const contacts: LegalTeamContactCandidate[] = [];
  const usedEmails = new Set<string>();
  const acceptedEmails: Array<{ email: string; role: SeniorityRole; label: string; isPersonal: boolean }> = [];

  for (const email of emailSet) {
    const cls = classifyEmailAddress(email, cleanDom);
    if (!cls.accepted || cls.blocked) continue;
    const isPersonal = !cls.isGenericInbox;
    acceptedEmails.push({ email, role: cls.role, label: cls.label, isPersonal });
  }

  // Pair named executives with matching personal email when possible
  for (const person of namedPeople.slice(0, 4)) {
    const tokens = person.fullName
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .split(/\s+/);
    const first = tokens[0] || '';
    const last = tokens[tokens.length - 1] || '';

    const matchedEmail = acceptedEmails.find(
      (e) =>
        !usedEmails.has(e.email) &&
        !GENERIC_NON_PERSON_EMAIL_RE.test(e.email.split('@')[0] || '') &&
        ((first.length >= 2 && e.email.split('@')[0].includes(first)) ||
          (last.length >= 3 && e.email.split('@')[0].includes(last))),
    );
    if (matchedEmail) usedEmails.add(matchedEmail.email);

    contacts.push({
      fullName: person.fullName,
      jobTitle: person.jobTitle,
      seniorityRole: person.seniorityRole,
      email: matchedEmail?.email || '',
      linkedinUrl: '',
      sourceUrl: pageUrl,
    });
  }

  // Add remaining direct corporate personal emails (and wholesale/partner emails if no personal found)
  const sortedUnused = acceptedEmails
    .filter((e) => !usedEmails.has(e.email))
    .sort((a, b) => Number(b.isPersonal) - Number(a.isPersonal));

  for (const item of sortedUnused.slice(0, 4)) {
    const localPart = item.email.split('@')[0] || '';
    if (GENERIC_NON_PERSON_EMAIL_RE.test(localPart) && contacts.some((c) => c.email)) continue;
    const inferredName = extractNameFromPersonalEmail(item.email);
    contacts.push({
      fullName: inferredName || (item.role === 'WHOLESALE_CHANNEL' ? 'Wholesale & Partnerships' : item.role === 'FOUNDER' ? 'Founder Inbox' : item.role === 'GENERIC_FALLBACK' ? 'Storefront Contact' : 'Executive Contact'),
      jobTitle: item.isPersonal ? 'Direct Corporate Email (Legal/Team Page)' : item.label,
      seniorityRole: item.role,
      email: item.email,
      linkedinUrl: '',
      sourceUrl: pageUrl,
    });
  }

  // Also capture personal LinkedIn `/in/` links on team pages
  const meta = extractHtmlMetadata(html);
  for (const liUrl of meta.linkedinPersonUrls.slice(0, 3)) {
    const slug = liUrl.match(/linkedin\.com\/in\/([^/?#]+)/i)?.[1] || '';
    const words = slug
      .replace(/-[0-9a-f]{5,}$/i, '')
      .replace(/-\d{3,}$/, '')
      .split(/[-_]+/)
      .filter((w) => w.length >= 2 && /^[a-z]+$/i.test(w))
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
    if (words.length < 2) continue;
    const fullName = words.slice(0, 3).join(' ');
    const existing = contacts.find((c) => c.fullName.toLowerCase() === fullName.toLowerCase());
    if (existing) {
      if (!existing.linkedinUrl) existing.linkedinUrl = liUrl;
    } else {
      const idx = html.indexOf(slug);
      const ctx = idx >= 0 ? html.slice(Math.max(0, idx - 180), idx + 220) : '';
      const inferredRole: SeniorityRole = /\b(founder|co-?founder|ceo|chief executive|owner|president)\b/i.test(ctx)
        ? 'FOUNDER'
        : /\b(sourcing|procurement|purchasing|buyer)\b/i.test(ctx)
          ? 'SOURCING'
          : /\b(product|r&d|formulat|packaging)\b/i.test(ctx)
            ? 'PRODUCT_DEV'
            : 'OPS_SUPPLY_CHAIN';
      contacts.push({
        fullName,
        jobTitle: inferredRole === 'FOUNDER' ? 'Founder / Leadership (Team Page)' : 'Team Page Profile',
        seniorityRole: inferredRole,
        email: '',
        linkedinUrl: liUrl,
        sourceUrl: pageUrl,
      });
    }
  }

  return { contacts, phones: phones.slice(0, 2) };
}

/**
 * Crawl statutory legal/privacy/impressum & team subpages on a verified brand website (with L2 CloakBrowser
 * fallback for 403/SPA pages) to recover personal executive emails, director names, and public phones.
 */
export async function discoverLegalAndTeamContacts(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  domain: string,
  countryCode = 'US',
): Promise<{ contactsUpserted: number; emailsFound: number; phoneFound: string }> {
  const cleanDom = domain.replace(/^www\./i, '').toLowerCase();
  if (!cleanDom) return { contactsUpserted: 0, emailsFound: 0, phoneFound: '' };

  const origin = `https://${cleanDom}`;
  const cc = countryCode.toUpperCase();
  const discoveredLegalPaths: string[] = [];

  // Peek homepage links to catch localized legal/team links automatically
  try {
    const home = await safePublicFetch(origin, { timeoutMs: 5000 });
    if (home.status >= 200 && home.status < 400) {
      for (const m of home.body.matchAll(/href=["'](\/[a-z0-9/_-]{2,70})["']/gi)) {
        const p = m[1].toLowerCase();
        if (/(impressum|imprint|mentions-legales|legal|privacy|team|founder|our-story|om-oss|kontakt|contact-information)/i.test(p)) {
          if (!discoveredLegalPaths.includes(p)) discoveredLegalPaths.push(p);
        }
      }
    }
  } catch {
    // proceed with statutory candidate paths
  }

  const regionalPaths =
    ['DE', 'AT', 'CH'].includes(cc)
      ? ['/impressum', '/kontakt', '/ueber-uns', '/datenschutz']
      : ['FR', 'BE'].includes(cc)
        ? ['/mentions-legales', '/contact', '/a-propos', '/politique-de-confidentialite']
        : ['SE', 'NO', 'DK', 'FI'].includes(cc)
          ? ['/om-oss', '/kontakt', '/privacy-policy', '/policies/privacy-policy']
          : ['/policies/privacy-policy', '/policies/contact-information', '/pages/team', '/pages/our-story', '/privacy-policy', '/imprint'];

  const targetPaths = [...new Set([...discoveredLegalPaths.slice(0, 4), ...regionalPaths])].slice(0, 6);
  const aggregatedContacts: LegalTeamContactCandidate[] = [];
  const discoveredPhones: string[] = [];
  let browserFallbackUsed = false;

  for (let i = 0; i < targetPaths.length; i += 3) {
    const batch = targetPaths.slice(i, i + 3);
    const settled = await Promise.allSettled(
      batch.map(async (subPath) => {
        const pageUrl = `${origin}${subPath}`;
        let html = '';
        let text = '';
        let status = 0;
        try {
          const res = await safePublicFetch(pageUrl, { timeoutMs: 4500 });
          status = res.status;
          html = res.body;
          text = htmlToText(res.body);
        } catch {
          status = 0;
        }

        // L2 CloakBrowser fallback (at most once per brand) when an important legal/team page is SPA or WAF-blocked
        const check = detectBlockedOrThinHtml(status, html);
        if (
          !browserFallbackUsed &&
          isBrowserFetchEnabled() &&
          (check.reason === 'WAF_CHALLENGE' || check.reason === 'THIN_SPA_SHELL' || status === 403) &&
          /(impressum|imprint|mentions-legales|team|founder|privacy)/i.test(subPath)
        ) {
          browserFallbackUsed = true;
          const rendered = await safeBrowserRender(pageUrl, {
            waitUntil: 'domcontentloaded',
            timeoutMs: 14_000,
            settleMs: 1100,
          });
          if (rendered && rendered.status >= 200 && rendered.status < 400 && rendered.html) {
            status = rendered.status;
            html = rendered.html;
            text = rendered.text || htmlToText(rendered.html);
          }
        }

        if (status < 200 || status >= 400 || !html) return null;
        return parseLegalAndTeamContacts(html, text, cleanDom, pageUrl);
      }),
    );

    for (const r of settled) {
      if (r.status !== 'fulfilled' || !r.value) continue;
      aggregatedContacts.push(...r.value.contacts);
      discoveredPhones.push(...r.value.phones);
    }
    if (aggregatedContacts.filter((c) => c.email).length >= 2) break;
  }

  let contactsUpserted = 0;
  let emailsFound = 0;
  const seenKey = new Set<string>();

  for (const c of aggregatedContacts.slice(0, 6)) {
    const dedup = `${c.fullName.toLowerCase()}::${c.email.toLowerCase()}`;
    if (seenKey.has(dedup)) continue;
    seenKey.add(dedup);

    await upsertContact(pool, workspaceId, brandId, {
      fullName: c.fullName,
      jobTitle: c.jobTitle,
      seniorityRole: c.seniorityRole,
      email: c.email,
      deliverability: c.email ? 'UNCHECKED' : c.linkedinUrl ? 'LINKEDIN_ONLY' : 'UNCHECKED',
      linkedinUrl: c.linkedinUrl,
      sourceProvider: 'LEGAL_IMPRESSUM_TEAM',
      sourceUrl: c.sourceUrl,
    });
    contactsUpserted++;
    if (c.email) emailsFound++;
  }

  const phoneFound = discoveredPhones[0] || '';
  if (phoneFound) {
    await pool.query(
      `UPDATE brands SET
         metadata = CASE
           WHEN COALESCE(metadata->>'hq_phone', '') = '' THEN COALESCE(metadata, '{}'::jsonb) || $2::jsonb
           ELSE metadata
         END,
         updated_at = NOW()
       WHERE id = $1`,
      [brandId, JSON.stringify({ hq_phone: phoneFound })],
    );
  }

  return { contactsUpserted, emailsFound, phoneFound };
}

/**
 * Pure parser for UK Companies House public company search HTML (`find-and-update.company-information.service.gov.uk`).
 */
export function parseUkCompaniesHouseSearchHtml(
  html: string,
  brandName: string,
): { companyNumber: string; companyName: string; address: string } | null {
  const normTarget = normalizeCompanyName(brandName);
  const compactTarget = normTarget.replace(/\s+/g, '');
  if (compactTarget.length < 3) return null;

  const matches = [
    ...html.matchAll(/<a[^>]+href=["']\/company\/([A-Z0-9]{6,10})["'][^>]*>([\s\S]{2,120}?)<\/a>/gi),
  ];

  for (let i = 0; i < matches.length; i++) {
    const m = matches[i];
    const companyNumber = m[1].trim();
    const rawName = m[2].replace(/<[^>]+>/g, ' ').replace(/&amp;/gi, '&').replace(/\s+/g, ' ').trim();
    const start = (m.index ?? 0) + m[0].length;
    const end = Math.min(matches[i + 1]?.index ?? html.length, start + 500);
    const tail = html.slice(start, end).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    if (/\b(dissolved|liquidation|converted\/closed)\b/i.test(tail)) continue;

    const normCand = normalizeCompanyName(rawName);
    const compactCand = normCand.replace(/\s+/g, '');
    const targetTokens = normTarget.split(/\s+/).filter(Boolean);
    const candTokens = normCand.split(/\s+/).filter(Boolean);
    const isStrongTokenPrefix =
      targetTokens.length >= 1 &&
      candTokens.length >= targetTokens.length &&
      targetTokens.every((t, idx) => candTokens[idx] === t) &&
      (targetTokens.length >= 2 || compactTarget.length >= 6);
    if (
      normCand === normTarget ||
      compactCand === compactTarget ||
      isStrongTokenPrefix
    ) {
      const addrMatch = tail.match(/-\s*([0-9A-Za-z][^|]{8,120}?(?:[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}))/);
      return {
        companyNumber,
        companyName: rawName,
        address: addrMatch?.[1]?.trim() || '',
      };
    }
  }
  return null;
}

/**
 * Pure parser for UK Companies House `/company/<number>/officers` HTML extracting active individual Directors.
 */
export function parseUkCompaniesHouseOfficersHtml(
  html: string,
): Array<{ fullName: string; roleTitle: string }> {
  const out: Array<{ fullName: string; roleTitle: string }> = [];
  const seen = new Set<string>();

  const blocks = html.split(/class=["'][^"']*appointment-\d+[^"']*["']/i).slice(1);
  for (const block of blocks) {
    if (/\bResigned\b/i.test(block.slice(0, 900))) continue;
    const nameMatch =
      block.match(/<a[^>]+href=["']\/officers\/[^"']+["'][^>]*>([\s\S]{3,100}?)<\/a>/i) ||
      block.match(/<span[^>]+id=["']officer-name-\d+["'][^>]*>([\s\S]{3,100}?)<\/span>/i);
    if (!nameMatch) continue;
    const rawName = nameMatch[1].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    const roleMatch = block.match(/id=["']officer-role-\d+["'][^>]*>\s*([^<]{3,50})\s*</i);
    const roleTitle = (roleMatch?.[1] || 'Director').replace(/\s+/g, ' ').trim();
    if (/secretary|corporate\s+director/i.test(roleTitle)) continue;

    // Convert "SMITH, Sarah Jane" -> "Sarah Jane Smith"
    let formatted = rawName;
    if (rawName.includes(',')) {
      const [lastRaw, firstRaw] = rawName.split(',').map((s) => s.trim());
      if (firstRaw && lastRaw) {
        formatted = `${firstRaw} ${lastRaw}`;
      }
    }
    formatted = formatted
      .split(/\s+/)
      .map((w) => (w === w.toUpperCase() && w.length >= 2 ? w.charAt(0) + w.slice(1).toLowerCase() : w))
      .join(' ')
      .trim();

    if (!isPlausiblePersonName(formatted)) continue;
    const key = formatted.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ fullName: formatted, roleTitle: `${roleTitle} (UK Companies House)` });
  }
  return out.slice(0, 4);
}

/**
 * Free official UK Companies House registry lookup for UK brands (extracts active Directors & registered address).
 */
export async function lookupUkCompaniesHouseForBrand(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  brandName: string,
): Promise<{ matched: boolean; companyNumber: string; officersUpserted: number }> {
  const cleanName = brandName.trim();
  if (cleanName.length < 3) return { matched: false, companyNumber: '', officersUpserted: 0 };

  try {
    const searchUrl = `https://find-and-update.company-information.service.gov.uk/search/companies?q=${encodeURIComponent(cleanName)}`;
    const searchRes = await safePublicFetch(searchUrl, { timeoutMs: 7000, accept: 'text/html' });
    if (searchRes.status !== 200) return { matched: false, companyNumber: '', officersUpserted: 0 };

    const hit = parseUkCompaniesHouseSearchHtml(searchRes.body, cleanName);
    if (!hit) return { matched: false, companyNumber: '', officersUpserted: 0 };

    const officersUrl = `https://find-and-update.company-information.service.gov.uk/company/${hit.companyNumber}/officers`;
    const offRes = await safePublicFetch(officersUrl, { timeoutMs: 7000, accept: 'text/html' });
    const officers = offRes.status === 200 ? parseUkCompaniesHouseOfficersHtml(offRes.body) : [];

    await pool.query(
      `UPDATE brands SET
         metadata = COALESCE(metadata, '{}'::jsonb) || $2::jsonb,
         updated_at = NOW()
       WHERE id = $1`,
      [
        brandId,
        JSON.stringify({
          uk_ch_number: hit.companyNumber,
          uk_ch_name: hit.companyName,
          ...(hit.address ? { hq_address: hit.address } : {}),
        }),
      ],
    );

    let officersUpserted = 0;
    for (const off of officers) {
      await upsertContact(pool, workspaceId, brandId, {
        fullName: off.fullName,
        jobTitle: off.roleTitle,
        seniorityRole: 'FOUNDER',
        email: '',
        deliverability: 'UNCHECKED',
        sourceProvider: 'UK_COMPANIES_HOUSE',
        sourceUrl: officersUrl,
      });
      officersUpserted++;
    }

    return { matched: true, companyNumber: hit.companyNumber, officersUpserted };
  } catch {
    return { matched: false, companyNumber: '', officersUpserted: 0 };
  }
}

function normalizeNameTokensForEmail(fullName: string): { first: string; last: string } | null {
  const stripped = String(fullName || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z\s'-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const tokens = stripped
    .split(/\s+/)
    .map((t) => t.replace(/[^a-zA-Z]/g, '').toLowerCase())
    .filter((t) => t.length >= 1);
  if (tokens.length < 2) return null;
  const first = tokens[0];
  const last = tokens[tokens.length - 1];
  if (first.length < 2 || last.length < 2) return null;
  return { first, last };
}

/**
 * Pure domain email pattern learner: given existing real corporate contacts on `@domain`,
 * infers the company's actual personal email naming convention (`first`, `first.last`, `f.last`, `flast`, `firstl`, `last`).
 */
export function learnDomainEmailPattern(
  contacts: Array<{ fullName?: string; email: string }>,
  domain: string,
): EmailPatternKind | null {
  const cleanDom = domain.replace(/^www\./i, '').toLowerCase();
  if (!cleanDom) return null;

  const votes = new Map<EmailPatternKind, number>();
  const vote = (kind: EmailPatternKind, weight = 1) => {
    votes.set(kind, (votes.get(kind) || 0) + weight);
  };

  for (const c of contacts) {
    const email = String(c.email || '').trim().toLowerCase();
    if (!email.endsWith(`@${cleanDom}`)) continue;
    const local = email.split('@')[0] || '';
    if (!local || GENERIC_NON_PERSON_EMAIL_RE.test(local)) continue;

    const nameTokens = normalizeNameTokensForEmail(c.fullName || '');
    if (nameTokens) {
      const { first, last } = nameTokens;
      const f = first[0];
      const l = last[0];
      if (local === `${first}.${last}`) vote('first.last', 3);
      else if (local === first) vote('first', 3);
      else if (local === `${f}.${last}`) vote('f.last', 3);
      else if (local === `${f}${last}`) vote('flast', 3);
      else if (local === `${first}${l}`) vote('firstl', 3);
      else if (local === last) vote('last', 2);
      continue;
    }

    // Structural fallback when name isn't paired yet (e.g., `sarah.jenkins@brand.com` or `s.jenkins@brand.com`)
    if (/^[a-z]{2,16}\.[a-z]{2,18}$/.test(local)) vote('first.last', 1);
    else if (/^[a-z]\.[a-z]{2,18}$/.test(local)) vote('f.last', 1);
  }

  let best: EmailPatternKind | null = null;
  let bestScore = 0;
  for (const [kind, score] of votes.entries()) {
    if (score > bestScore) {
      best = kind;
      bestScore = score;
    }
  }
  return best;
}

/** Build a single candidate email for a person using a specific pattern kind. */
export function formatEmailForPattern(fullName: string, domain: string, pattern: EmailPatternKind): string {
  const cleanDom = domain.replace(/^www\./i, '').toLowerCase();
  const tokens = normalizeNameTokensForEmail(fullName);
  if (!cleanDom || !tokens) return '';
  const { first, last } = tokens;
  switch (pattern) {
    case 'first':
      return `${first}@${cleanDom}`;
    case 'first.last':
      return `${first}.${last}@${cleanDom}`;
    case 'f.last':
      return `${first[0]}.${last}@${cleanDom}`;
    case 'flast':
      return `${first[0]}${last}@${cleanDom}`;
    case 'firstl':
      return `${first}${last[0]}@${cleanDom}`;
    case 'last':
      return `${last}@${cleanDom}`;
  }
}

export type SmtpEmailVerdict = 'DELIVERABLE' | 'CATCH_ALL' | 'INVALID' | 'MX_VALID' | 'NO_MX';

export interface SmtpDomainProbeResult {
  mxHost: string;
  smtpReachable: boolean;
  isCatchAll: boolean;
  mailboxValidationSupported: boolean;
  verdicts: Record<string, SmtpEmailVerdict>;
}

/** Pure SMTP response classifier preventing false INVALID flags when remote MX rejects sender IP policy. */
export function classifySmtpRcptResponse(code: number, message: string): 'ACCEPT' | 'USER_UNKNOWN' | 'POLICY_OR_TEMP' {
  if (code === 250 || code === 251) return 'ACCEPT';
  if (code >= 400 && code < 500) return 'POLICY_OR_TEMP';
  const msg = String(message || '').toLowerCase();
  if (
    /(spamhaus|blocklist|blacklist|rbl|policy|client host|reverse dns|ptr|spf|dkim|dmarc|relay access denied|access denied|service unavailable|too many|rate limit|reputation)/i.test(
      msg,
    )
  ) {
    return 'POLICY_OR_TEMP';
  }
  if (
    code === 550 ||
    code === 551 ||
    code === 553 ||
    /(user unknown|no such user|does not exist|unknown user|mailbox unavailable|invalid recipient|recipient address rejected|account disabled|mailbox not found|5\.1\.1)/i.test(
      msg,
    )
  ) {
    return 'USER_UNKNOWN';
  }
  return 'POLICY_OR_TEMP';
}

async function runSmtpSession(
  mxHost: string,
  domain: string,
  emails: string[],
  timeoutMs = 6500,
): Promise<{ smtpReachable: boolean; isCatchAll: boolean; mailboxValidationSupported: boolean; verdicts: Record<string, SmtpEmailVerdict> }> {
  const verdicts: Record<string, SmtpEmailVerdict> = {};
  for (const e of emails) verdicts[e] = 'MX_VALID';

  return new Promise((resolve) => {
    let settled = false;
    let isCatchAll = false;
    let mailboxValidationSupported = false;
    let smtpReachable = false;

    const socket = net.createConnection({ host: mxHost, port: 25 });
    socket.setTimeout(timeoutMs);
    const timer = setTimeout(() => finish(), timeoutMs);

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        socket.write('QUIT\r\n');
      } catch {
        // ignore write errors on closing socket
      }
      socket.destroy();
      resolve({ smtpReachable, isCatchAll, mailboxValidationSupported, verdicts });
    };

    let buffer = '';
    let replyLines: string[] = [];
    let step: 'BANNER' | 'EHLO' | 'MAIL_FROM' | 'CATCH_ALL' | 'RCPT' = 'BANNER';
    let emailIdx = 0;
    const randomProbe = `zz_nonexist_check_${Math.floor(100000 + Math.random() * 899999)}@${domain}`;

    const sendLine = (line: string) => {
      try {
        socket.write(`${line}\r\n`);
      } catch {
        finish();
      }
    };

    const handleReply = (code: number, fullMsg: string) => {
      if (step === 'BANNER') {
        if (code !== 220) return finish();
        smtpReachable = true;
        step = 'EHLO';
        sendLine('EHLO mail-check.lancco.com');
        return;
      }
      if (step === 'EHLO') {
        if (code < 200 || code >= 300) return finish();
        step = 'MAIL_FROM';
        sendLine('MAIL FROM:<>');
        return;
      }
      if (step === 'MAIL_FROM') {
        if (code < 200 || code >= 300) return finish();
        step = 'CATCH_ALL';
        sendLine(`RCPT TO:<${randomProbe}>`);
        return;
      }
      if (step === 'CATCH_ALL') {
        const cls = classifySmtpRcptResponse(code, fullMsg);
        if (cls === 'ACCEPT') {
          isCatchAll = true;
          for (const e of emails) verdicts[e] = 'CATCH_ALL';
          return finish();
        }
        if (cls === 'USER_UNKNOWN') {
          mailboxValidationSupported = true;
          if (emails.length === 0) return finish();
          step = 'RCPT';
          sendLine(`RCPT TO:<${emails[0]}>`);
          return;
        }
        // Policy/greylist rejection on random probe -> stay safe with MX_VALID
        return finish();
      }
      if (step === 'RCPT') {
        const currentEmail = emails[emailIdx];
        const cls = classifySmtpRcptResponse(code, fullMsg);
        if (cls === 'ACCEPT') verdicts[currentEmail] = 'DELIVERABLE';
        else if (cls === 'USER_UNKNOWN') verdicts[currentEmail] = 'INVALID';
        else verdicts[currentEmail] = 'MX_VALID';

        emailIdx++;
        if (emailIdx >= emails.length) {
          return finish();
        }
        sendLine(`RCPT TO:<${emails[emailIdx]}>`);
      }
    };

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || '';
      for (const line of lines) {
        if (!line) continue;
        // Accumulate multi-line SMTP reply (`250-...` / `550-...`) and emit full message on terminating `NNN `
        const m = line.match(/^(\d{3})([ -])(.*)$/);
        if (!m) continue;
        replyLines.push(m[3]);
        if (m[2] === ' ') {
          const fullMsg = replyLines.join(' ');
          replyLines = [];
          handleReply(Number(m[1]), fullMsg);
          if (settled) return;
        }
      }
    });

    socket.on('error', () => finish());
    socket.on('timeout', () => finish());
    socket.on('close', () => finish());
  });
}

/**
 * Zero-cost L2 direct SMTP RCPT TO + Catch-All verifier for emails sharing a domain.
 * Never transmits email body/DATA and falls back cleanly to `MX_VALID` on greylisting or port-25 policy blocks.
 */
export async function probeDomainEmailsViaSmtp(
  domain: string,
  emails: string[],
): Promise<SmtpDomainProbeResult> {
  const cleanDom = domain.replace(/^www\./i, '').trim().toLowerCase();
  const cleanEmails = [...new Set(emails.map((e) => e.trim().toLowerCase()).filter((e) => e.endsWith(`@${cleanDom}`)))];

  let mxRecords: Array<{ exchange: string; priority: number }> = [];
  try {
    mxRecords = await withTimeout(resolveMx(cleanDom), 4000, 'MX resolve timeout');
  } catch {
    const verdicts: Record<string, SmtpEmailVerdict> = {};
    for (const e of cleanEmails) verdicts[e] = 'NO_MX';
    return { mxHost: '', smtpReachable: false, isCatchAll: false, mailboxValidationSupported: false, verdicts };
  }

  if (mxRecords.length === 0) {
    const verdicts: Record<string, SmtpEmailVerdict> = {};
    for (const e of cleanEmails) verdicts[e] = 'NO_MX';
    return { mxHost: '', smtpReachable: false, isCatchAll: false, mailboxValidationSupported: false, verdicts };
  }

  mxRecords.sort((a, b) => a.priority - b.priority);
  const cappedEmails = cleanEmails.slice(0, 24);
  const allVerdicts: Record<string, SmtpEmailVerdict> = {};
  for (const e of cleanEmails) allVerdicts[e] = 'MX_VALID';

  let mxHost = mxRecords[0].exchange;
  let smtpReachable = false;
  let isCatchAll = false;
  let mailboxValidationSupported = false;

  const chunks: string[][] = cappedEmails.length === 0 ? [[]] : [];
  for (let i = 0; i < cappedEmails.length; i += 8) {
    chunks.push(cappedEmails.slice(i, i + 8));
  }

  for (let ci = 0; ci < chunks.length; ci++) {
    let session = await runSmtpSession(mxHost, cleanDom, chunks[ci]);
    // Fall back to secondary MX if primary is unreachable on first chunk
    if (ci === 0 && !session.smtpReachable && mxRecords.length > 1) {
      mxHost = mxRecords[1].exchange;
      session = await runSmtpSession(mxHost, cleanDom, chunks[ci]);
    }
    smtpReachable = smtpReachable || session.smtpReachable;
    isCatchAll = isCatchAll || session.isCatchAll;
    mailboxValidationSupported = mailboxValidationSupported || session.mailboxValidationSupported;
    Object.assign(allVerdicts, session.verdicts);
    if (session.isCatchAll) {
      for (const e of cleanEmails) allVerdicts[e] = 'CATCH_ALL';
      break;
    }
    if (!session.smtpReachable) break;
  }

  return {
    mxHost,
    smtpReachable,
    isCatchAll,
    mailboxValidationSupported,
    verdicts: allVerdicts,
  };
}

export interface PhoneClassification {
  raw: string;
  normalized: string;
  kind: 'TOLL_FREE_CS' | 'LOCAL_DIRECT' | 'INVALID';
  label: string;
}

/** Classify discovered public phone numbers into toll-free customer support hotlines vs direct/local business lines. */
export function classifyBusinessPhone(rawPhone: string): PhoneClassification {
  const raw = String(rawPhone || '').trim();
  const digits = raw.replace(/\D/g, '');
  if (digits.length < 7 || digits.length > 15) {
    return { raw, normalized: raw, kind: 'INVALID', label: '号码格式异常' };
  }

  const isTollFree =
    /^1?(?:800|888|877|866|855|844|833)\d{7}$/.test(digits) ||
    /^(?:0?800|0?808|44800|44808|49800|33800|33805|1300|1800|611300|611800)\d{5,9}$/.test(digits);

  if (isTollFree) {
    return { raw, normalized: raw, kind: 'TOLL_FREE_CS', label: '客服免费总机 (Toll-Free)' };
  }
  return { raw, normalized: raw, kind: 'LOCAL_DIRECT', label: '办公固话 / 直线' };
}

export type ExecutiveTenureStatus = 'ACTIVE_CONFIRMED' | 'LIKELY_DEPARTED' | 'UNCONFIRMED';

/** Pure evaluator checking whether search hits confirm a named executive is still active at the brand (or departed). */
export function evaluateExecutiveTenureFromHits(
  fullName: string,
  brandName: string,
  domain: string | null,
  hits: Array<{ title: string; url: string; content: string }>,
): { status: ExecutiveTenureStatus; evidence: string } {
  const nameTokens = fullName
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((t) => t.length >= 2);
  if (nameTokens.length < 2) return { status: 'UNCONFIRMED', evidence: '' };

  const namePattern = new RegExp(`\\b${nameTokens.join('[^a-z0-9]+')}\\b`, 'i');
  const cleanBrand = brandName.trim().toLowerCase();
  if (!cleanBrand) return { status: 'UNCONFIRMED', evidence: '' };
  const brandStem = cleanBrand.replace(/[^a-z0-9]/g, '');
  const domStem = (domain || '').replace(/^www\./i, '').split('.')[0]?.toLowerCase().replace(/[^a-z0-9]/g, '') || '';

  const escapedBrand = cleanBrand.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const currentRole = new RegExp(`(?:\\bat|@)\\s+${escapedBrand}\\b|\\b${escapedBrand}\\b[^.\\n]{0,35}\\b(?:present|current)\\b`, 'i');
  const departedRe = new RegExp(
    `\\b(?:former|formerly|ex[-\\s]|previously|past|departed)\\b[^.\\n]{0,45}\\b${escapedBrand}\\b|\\b${escapedBrand}\\b[^.\\n]{0,25}\\(20\\d{2}\\s*[-–—]\\s*20\\d{2}\\)`,
    'i',
  );

  const role = /\b(?:procurement|purchasing|sourcing|buyer|supply chain|operations|founder|owner|director|manager|head of|president|vp|ceo|coo|product development|packaging)\b/i;
  // Scan ALL matching hits for departure evidence BEFORE returning ACTIVE_CONFIRMED
  let firstActiveEvidence = '';
  for (const h of hits) {
    const text = `${h.title} ${h.content}`;
    const lower = text.toLowerCase();
    const compact = lower.replace(/[^a-z0-9]/g, '');
    const nameMatched = namePattern.test(text);
    const brandMatched =
      (brandStem.length >= 4 && compact.includes(brandStem)) ||
      (domStem.length >= 4 && compact.includes(domStem));
    if (!nameMatched || !brandMatched) continue;

    if (departedRe.test(text)) {
      return { status: 'LIKELY_DEPARTED', evidence: h.title.slice(0, 120) };
    }
    if (!firstActiveEvidence && role.test(text) && currentRole.test(text)) {
      firstActiveEvidence = h.title.slice(0, 120);
    }
  }

  if (firstActiveEvidence) {
    return { status: 'ACTIVE_CONFIRMED', evidence: firstActiveEvidence };
  }

  return { status: 'UNCONFIRMED', evidence: '' };
}
