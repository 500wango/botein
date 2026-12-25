import { createHash } from 'node:crypto';
import type pg from 'pg';
import * as XLSX from 'xlsx';
import { mapWithConcurrency } from '../lib/concurrency.ts';
import {
  classifyEmailAddress,
  classifyShipperType,
  detectCategoriesFromText,
  detectGiantParent,
  doesCustomsConsigneeMatchBrand,
  isHouseholdCleaningCustomsCargo,
  normalizeCompanyName,
  normalizeDomain,
  type SeniorityRole,
  upsertBrandEntity,
  upsertContact,
  upsertSignal,
} from '../lib/entity-gate.ts';
import {
  aisaGetTradeCompanyContacts,
  aisaGetTradeCompanyShipments,
  aisaSearchCustomsShipments,
  aisaSearchTradeImporters,
  getAisaApiKey,
  isAisaInBalanceCooldown,
  type AisaTradeContactRow,
} from '../lib/aisa-gateway.ts';
import { isBrowserFetchEnabled, safeBrowserRender } from '../lib/browser-fetch.ts';
import { resolveEntityWebsiteAndLinkedin } from '../lib/entity-resolver.ts';
import { recalculateBrandOpportunity } from '../lib/scoring.ts';
import { searchSearxng } from '../lib/ssrf.ts';

interface RawCustomsRow {
  consignee: string;
  shipper: string;
  shipperCountry: string;
  hsCode: string;
  productDesc: string;
  teu: number;
  weightKg: number | null;
  arrivalDate: string | null;
  sourceRef?: string;
  importerId?: string;
  website?: string;
}

function mapTradeContactToSeniority(c: AisaTradeContactRow): SeniorityRole {
  const t = `${c.jobTitle} ${c.department} ${c.seniority}`.toLowerCase();
  if (/\b(founder|co-?founder|ceo|chief executive|owner|(?<!vice\s)president|managing director)\b/.test(t)) return 'FOUNDER';
  if (c.department === 'purchasing' || /\b(sourcing|procurement|purchasing|buyer|vendor|import)\b/.test(t)) return 'SOURCING';
  if (/\b(product dev|r&d|formulat|packaging|innovation)\b/.test(t)) return 'PRODUCT_DEV';
  if (c.department === 'operations' || c.department === 'quality' || /\b(coo|operations|supply chain|logistics|quality|merchandising)\b/.test(t)) {
    return 'OPS_SUPPLY_CHAIN';
  }
  if (c.department === 'management' || c.seniority === 'owner' || c.seniority === 'c_level' || c.seniority === 'executive') {
    return 'OPS_SUPPLY_CHAIN';
  }
  return 'WHOLESALE_CHANNEL';
}

async function enrichBrandWithAisaTradeContacts(
  pool: pg.Pool,
  workspaceId: string,
  aisaKey: string,
  brandId: string,
  companyId: string,
  knownDomain?: string,
): Promise<{ contactsUpserted: number; resolvedDomain: string }> {
  if (!aisaKey || !companyId || isAisaInBalanceCooldown()) {
    return { contactsUpserted: 0, resolvedDomain: '' };
  }
  const cleanKnown = normalizeDomain(knownDomain || '');
  const res = await aisaGetTradeCompanyContacts(pool, workspaceId, aisaKey, companyId, {
    domain: cleanKnown || undefined,
    limit: 3,
    minEmailStatus: 'verified',
  });
  if (!res.ok) return { contactsUpserted: 0, resolvedDomain: '' };

  const resolvedDomain = normalizeDomain(res.domain || cleanKnown || '');
  if (resolvedDomain) {
    await pool.query(
      `UPDATE brands
       SET normalized_domain = COALESCE(NULLIF(normalized_domain, ''), $2),
           website = COALESCE(NULLIF(website, ''), $3),
           updated_at = NOW()
       WHERE id = $1 AND workspace_id = $4`,
      [brandId, resolvedDomain, `https://${resolvedDomain}`, workspaceId],
    );
  }

  let contactsUpserted = 0;
  for (const c of res.contacts) {
    const email = (c.email || '').trim().toLowerCase();
    if (!email) continue;
    const emailCls = classifyEmailAddress(email, resolvedDomain || undefined);
    if (!emailCls.accepted || emailCls.blocked || emailCls.role === 'GENERIC_FALLBACK') continue;
    if (resolvedDomain) {
      const emailDom = email.split('@')[1]?.replace(/^www\./, '') || '';
      if (emailDom && emailDom !== resolvedDomain && !emailDom.endsWith(`.${resolvedDomain}`)) continue;
    }
    const role = mapTradeContactToSeniority(c);
    const hasTitleSignal = Boolean(`${c.jobTitle || ''} ${c.department || ''} ${c.seniority || ''}`.trim());
    await upsertContact(pool, workspaceId, brandId, {
      fullName: c.fullName,
      jobTitle: c.jobTitle,
      seniorityRole: role,
      email,
      deliverability: c.deliverability,
      linkedinUrl: c.linkedinUrl,
      sourceProvider: 'AISA_TRADE_CONTACTS',
      sourceUrl: c.linkedinUrl || (resolvedDomain ? `https://${resolvedDomain}` : ''),
      confidenceScore: c.deliverability === 'DELIVERABLE' ? (hasTitleSignal ? 93 : 72) : 65,
      verificationNotes: `AIsa 海关贸易库直出 (${c.department || 'procurement'} · ${c.deliverability})`,
    });
    contactsUpserted++;
  }
  return { contactsUpserted, resolvedDomain };
}

function pickField(row: Record<string, unknown>, candidates: string[]): string {
  const entries = Object.entries(row);
  for (const cand of candidates) {
    const exact = entries.find(([k]) => k.trim().toLowerCase() === cand);
    if (exact && exact[1] != null && String(exact[1]).trim()) return String(exact[1]).trim();
  }
  for (const cand of candidates) {
    const fuzzy = entries.find(([k]) => k.trim().toLowerCase().includes(cand));
    if (fuzzy && fuzzy[1] != null && String(fuzzy[1]).trim()) return String(fuzzy[1]).trim();
  }
  return '';
}

function parseDateIso(raw: string): string | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return null;

  // Handle Excel serial date numbers (e.g. 46310 -> 2026-10-15) emitted by SheetJS in UTC/XLSX
  if (/^\d{5}(?:\.\d+)?$/.test(trimmed)) {
    const serial = Number(trimmed);
    if (Number.isFinite(serial) && serial >= 25569 && serial <= 73050) {
      const utcMs = Math.round((serial - 25569) * 86_400_000);
      const iso = new Date(utcMs).toISOString().slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
    }
    return null;
  }

  const parsed = new Date(trimmed);
  if (Number.isFinite(parsed.getTime())) {
    const year = parsed.getUTCFullYear();
    if (year >= 1970 && year <= 2100) {
      const iso = parsed.toISOString().slice(0, 10);
      if (/^\d{4}-\d{2}-\d{2}$/.test(iso)) return iso;
    }
  }
  return null;
}

export function parseCustomsSpreadsheet(buffer: Buffer): RawCustomsRow[] {
  const wb = XLSX.read(buffer, { type: 'buffer' });
  const sheetName = wb.SheetNames[0];
  if (!sheetName) return [];
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[sheetName], { defval: '' });

  const out: RawCustomsRow[] = [];
  for (const r of rows.slice(0, 2000)) {
    const consignee = pickField(r, ['consignee', 'importer', 'buyer', 'us importer', '收货人', '采购商', '进口商']);
    const shipper = pickField(r, ['shipper', 'supplier', 'exporter', 'vendor', '发货人', '供应商', '出口商']);
    if (!consignee || !shipper) continue;

    const hsCode = pickField(r, ['hs_code', 'hs code', 'hscode', 'hs', '税则号', 'hs编码', '海关编码']);
    const productDesc = pickField(r, ['product_desc', 'product', 'description', 'goods', 'cargo', '品名', '货物描述', '产品描述']);
    const shipperCountry = pickField(r, ['shipper_country', 'origin', 'country', '起运国', '发货国']) || 'CN';
    const teuRaw = Number(pickField(r, ['teu', 'teu_count', 'containers', '柜量', '箱量']));
    const weightRaw = Number(pickField(r, ['weight_kg', 'weight', 'gross_weight', '重量', '毛重']));
    const arrivalDate = parseDateIso(pickField(r, ['arrival_date', 'date', 'eta', 'port_date', '到港日期', '日期']));

    out.push({
      consignee,
      shipper,
      shipperCountry: shipperCountry.slice(0, 40),
      hsCode: hsCode.slice(0, 30),
      productDesc: productDesc.slice(0, 500),
      teu: Number.isFinite(teuRaw) && teuRaw > 0 ? teuRaw : 1,
      weightKg: Number.isFinite(weightRaw) && weightRaw > 0 ? weightRaw : null,
      arrivalDate,
    });
  }
  return out;
}

export async function ingestCustomsRows(
  pool: pg.Pool,
  workspaceId: string,
  rows: RawCustomsRow[],
  options: { sourceRef?: string; resolveDomains?: boolean; peerFilter?: string } = {},
): Promise<{
  totalRows: number;
  insertedShipments: number;
  existingShipments: number;
  matchedBrands: number;
  createdBrands: number;
  excludedGiants: number;
  affectedBrandIds: string[];
}> {
  let insertedShipments = 0;
  let existingShipments = 0;
  let matchedBrands = 0;
  let createdBrands = 0;
  let excludedGiants = 0;
  const affectedBrandIds = new Set<string>();
  const peerNeedle = (options.peerFilter || '').trim().toLowerCase();

  // Group by normalized consignee to deduplicate entity resolution
  const byConsignee = new Map<string, { rawName: string; rows: RawCustomsRow[] }>();
  for (const r of rows) {
    if (peerNeedle && !r.shipper.toLowerCase().includes(peerNeedle)) continue;
    const norm = normalizeCompanyName(r.consignee);
    if (!norm || norm.length < 3) continue;
    if (!byConsignee.has(norm)) byConsignee.set(norm, { rawName: r.consignee, rows: [] });
    byConsignee.get(norm)!.rows.push(r);
  }

  for (const [normConsignee, group] of byConsignee) {
    // Skip pure freight forwarders & obvious non-cleaning vertical companies acting as consignee
    if (isNonCleaningCustomsNoiseCompany(group.rawName)) continue;

    // Require at least one row with cleaning-relevant cargo/HS code (prevents food/machinery/electronics leaks)
    const cleanRows = group.rows.filter(
      (r) => !r.productDesc && !r.hsCode ? true : isHouseholdCleaningCustomsCargo(r.hsCode, r.productDesc, group.rawName),
    );
    if (cleanRows.length === 0) continue;
    group.rows = cleanRows;

    const giant = detectGiantParent(group.rawName);
    if (giant.isGiant) {
      excludedGiants++;
      continue;
    }

    // Try matching existing brand via pg_trgm (guarded by strict consignee alignment to block cross-industry homonyms)
    const matchRes = await pool.query<{ id: string; canonical_name: string; aliases: string[] }>(
      `SELECT id, canonical_name, aliases FROM brands
       WHERE workspace_id = $1
         AND (normalized_name = $2 OR similarity(normalized_name, $2) >= 0.72 OR $3 = ANY(aliases))
       ORDER BY (normalized_name = $2) DESC, similarity(normalized_name, $2) DESC
       LIMIT 3`,
      [workspaceId, normConsignee, group.rawName],
    );

    let brandId = matchRes.rows.find((row) =>
      doesCustomsConsigneeMatchBrand(group.rawName, row.canonical_name, row.aliases || []),
    )?.id;
    const cats = detectCategoriesFromText(group.rows.map((x) => x.productDesc).join(' '));

    if (brandId) {
      matchedBrands++;
      await pool.query(
        `UPDATE brands SET
          aliases = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(aliases || ARRAY[$2]::text[]) AS x)),
          discovery_sources = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(discovery_sources || ARRAY['CUSTOMS_BOL_ENGINE']::text[]) AS x)),
          updated_at = NOW()
         WHERE id = $1`,
        [brandId, group.rawName],
      );
    } else {
      let website = group.rows.find((x) => x.website)?.website || '';
      let domain = normalizeDomain(website);
      let linkedinUrl = '';
      if (!domain && options.resolveDomains !== false) {
        const links = await resolveEntityWebsiteAndLinkedin(group.rawName, 'detergent cleaning importer');
        website = links.website;
        domain = links.domain;
        linkedinUrl = links.linkedinUrl;
      } else if (domain && !/^https?:\/\//i.test(website)) {
        website = `https://${domain}`;
      }
      const created = await upsertBrandEntity(pool, workspaceId, {
        canonicalName: group.rawName,
        aliases: [group.rawName],
        domain,
        website,
        linkedinUrl,
        icpSegment: cats.length ? 'A1_NATIVE' : 'B_DISTRIBUTOR',
        categories: cats.length ? cats : ['LAUNDRY_PODS'],
        discoverySource: 'CUSTOMS_BOL_ENGINE',
      });
      brandId = created.id;
      if (created.created) createdBrands++;
      else matchedBrands++;
    }

    affectedBrandIds.add(brandId);

    for (const r of group.rows) {
      const shipperType = classifyShipperType(r.shipper);
      const fp = createHash('sha256')
        .update(`${normConsignee}|${r.shipper.toLowerCase()}|${r.hsCode}|${r.arrivalDate || ''}|${r.productDesc.slice(0, 80)}`)
        .digest('hex');

      const ins = await pool.query(
        `INSERT INTO customs_shipments (
          workspace_id, brand_id, fingerprint, consignee_raw, consignee_normalized,
          shipper_raw, shipper_type, shipper_country, hs_code, product_desc, teu_count, weight_kg, arrival_date, source_ref
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
        ON CONFLICT (workspace_id, fingerprint) DO NOTHING`,
        [
          workspaceId, brandId, fp, r.consignee, normConsignee,
          r.shipper, shipperType, r.shipperCountry, r.hsCode, r.productDesc,
          r.teu, r.weightKg, r.arrivalDate, r.sourceRef || options.sourceRef || 'UPLOAD',
        ],
      );
      if (ins.rowCount) {
        insertedShipments++;
      } else {
        existingShipments++;
        // Reattach orphaned records without counting them as new shipments.
        await pool.query(
          `UPDATE customs_shipments SET brand_id = $2
           WHERE workspace_id = $1 AND fingerprint = $3 AND brand_id IS NULL`,
          [workspaceId, brandId, fp],
        );
      }
    }

    // One persisted row supplies the quote; totals cover all distinct shipments in scope.
    const { rows: [sample] } = await pool.query<{
      consignee_raw: string; shipper_raw: string; shipper_type: string; hs_code: string;
      product_desc: string; source_ref: string; tickets: number; teu: string; latest: string | null;
    }>(
      `SELECT consignee_raw, shipper_raw, shipper_type, hs_code, product_desc, source_ref,
              (COUNT(*) OVER ())::int AS tickets, SUM(teu_count) OVER () AS teu,
              (MAX(arrival_date) OVER ())::text AS latest
       FROM customs_shipments WHERE workspace_id = $1 AND brand_id = $2
         AND ($3 = '' OR strpos(lower(shipper_raw), $3) > 0)
       ORDER BY (shipper_type = 'TRADING_CO') DESC, arrival_date DESC NULLS LAST, id LIMIT 1`,
      [workspaceId, brandId, peerNeedle],
    );
    if (!sample) continue;
    const trading = sample.shipper_type === 'TRADING_CO';
    const totals = `${sample.tickets} 票 / ${Number(sample.teu).toFixed(1)} TEU`;
    const allDescs = group.rows.map((x) => x.productDesc).join(' ');
    const isBrandedParallelReseller =
      /\b(tide|ariel|downy|gain|persil|huggies|colgate|dove|clorox|lysol|febreze|finish quantum|cascade|pampers)\b/i.test(allDescs) &&
      !options.peerFilter;

    if (isBrandedParallelReseller) {
      await pool.query(
        `UPDATE brands
         SET icp_segment = 'B_DISTRIBUTOR',
             metadata = COALESCE(metadata, '{}'::jsonb) || '{"branded_goods_reseller": true}'::jsonb,
             updated_at = NOW()
         WHERE id = $1 AND workspace_id = $2`,
        [brandId, workspaceId],
      );
    }

    const bolUrl = /^https?:\/\//i.test(sample.source_ref) ? sample.source_ref : '';
    await upsertSignal(pool, workspaceId, brandId, {
      signalType: trading ? 'TRADING_CO_IMPORTER' : 'OEM_IMPORTER',
      trustTier: 'STRUCTURED_FACT',
      severityScore: isBrandedParallelReseller ? 8 : trading ? 25 : 22,
      sampleSize: sample.tickets,
      snapshot: true,
      headline: isBrandedParallelReseller
        ? `海关提单命中大牌成品分销记录（含 Tide/Huggies/Ariel 等品牌成品，非自有贴牌优先）`
        : peerNeedle
          ? `同行工厂反查证实正从 ${sample.shipper_raw} 进口（${totals}）`
          : trading
            ? `海关提单证实正从外贸中间商 (${sample.shipper_raw}) 进口，累计 ${totals}`
            : `海关提单累计 ${totals}（发货方：${sample.shipper_raw}）`,
      summary: `最近到港：${sample.latest || '未标明'}；样本 HS 编码：${sample.hs_code || '未标明'}；货物描述：${sample.product_desc || '未标明'}。`,
      verbatimQuotes: [
        {
          quote: `Consignee: ${sample.consignee_raw} | Shipper: ${sample.shipper_raw} | HS: ${sample.hs_code} | ${sample.product_desc.slice(0, 180)}`,
          url: bolUrl,
        },
      ],
      sourceConnectorType: 'CUSTOMS_BOL_ENGINE',
      sourceUrl: bolUrl,
      dedupKey: peerNeedle ? `bol:${brandId}:${peerNeedle}` : `bol:${brandId}`,
    });
  }

  return {
    totalRows: rows.length,
    insertedShipments,
    existingShipments,
    matchedBrands,
    createdBrands,
    excludedGiants,
    affectedBrandIds: [...affectedBrandIds],
  };
}

export interface ParsedImportYetiSupplier {
  supplierName: string;
  country: string;
  shipments: number;
  lastDate: string | null;
  hsCode: string;
}

const COUNTRY_NAME_TO_ISO: Record<string, string> = {
  china: 'CN',
  'hong kong': 'HK',
  taiwan: 'TW',
  vietnam: 'VN',
  'south korea': 'KR',
  korea: 'KR',
  india: 'IN',
  germany: 'DE',
  italy: 'IT',
  poland: 'PL',
  mexico: 'MX',
  canada: 'CA',
  japan: 'JP',
  thailand: 'TH',
  malaysia: 'MY',
  indonesia: 'ID',
  turkey: 'TR',
  'united kingdom': 'GB',
  uk: 'GB',
  france: 'FR',
  netherlands: 'NL',
  spain: 'ES',
};

function normalizeSupplierCountry(raw: string): string {
  const clean = String(raw || '').trim();
  if (!clean) return 'CN';
  if (/^[A-Z]{2}$/.test(clean)) return clean;
  const mapped = COUNTRY_NAME_TO_ISO[clean.toLowerCase()];
  return mapped || clean.slice(0, 20);
}

/**
 * Pure parser extracting real overseas suppliers, countries, shipment counts & HS codes
 * from a rendered ImportYeti company profile page (HTML + visible text).
 */
export function parseImportYetiCompanyPage(
  html: string,
  text: string,
): { totalShipments: number | null; suppliers: ParsedImportYetiSupplier[]; hsCodes: string[] } {
  const combined = `${text || ''}\n${html || ''}`;
  const hsCodes = [...new Set([...combined.matchAll(/\b(340[125](?:\.\d{2})?)\b/g)].map((m) => m[1]))];
  const defaultHs = hsCodes[0] || '3402';

  const totalMatch =
    text.match(/(\d{1,3}(?:,\d{3})+|\d{1,5})\s+(?:total\s+)?(?:sea\s+)?shipments?\b/i) ||
    html.match(/"total_shipments"\s*:\s*(\d{1,6})/i);
  const totalShipments = totalMatch ? Number(totalMatch[1].replace(/,/g, '')) : null;

  const byKey = new Map<string, ParsedImportYetiSupplier>();
  const addSupplier = (rawName: string, country: string, shipments: number, lastDate: string | null) => {
    const cleanName = rawName
      .replace(/<[^>]+>/g, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleanName || cleanName.length < 3 || cleanName.length > 90) return;
    if (/^(view all|see more|top suppliers?|all suppliers?|unknown|n\/a|importyeti|sign in|log in)$/i.test(cleanName)) return;
    if (classifyShipperType(cleanName) === 'LOGISTICS') return;
    const key = normalizeCompanyName(cleanName);
    if (!key || key.length < 3) return;
    const existing = byKey.get(key);
    const safeShipments = Number.isFinite(shipments) && shipments > 0 ? Math.round(shipments) : 1;
    if (!existing || safeShipments > existing.shipments) {
      byKey.set(key, {
        supplierName: cleanName,
        country: normalizeSupplierCountry(country),
        shipments: safeShipments,
        lastDate: lastDate || existing?.lastDate || null,
        hsCode: defaultHs,
      });
    }
  };

  // 1. Structured JSON payloads embedded in hydrated SPA scripts
  for (const m of html.matchAll(
    /"(?:supplier_name|shipper_name|name)"\s*:\s*"([^"]{3,85})"[^{}]{0,220}?"(?:shipments?|total_shipments|shipment_count)"\s*:\s*(\d{1,5})(?:[^{}]{0,180}?"(?:country|country_code|origin)"\s*:\s*"([^"]{2,30})")?/gi,
  )) {
    addSupplier(m[1], m[3] || 'CN', Number(m[2]), null);
  }

  // 2. Rendered anchor tags pointing to `/supplier/<slug>` with strictly bounded per-row tail metadata
  const anchorMatches = [
    ...html.matchAll(/<a[^>]+href=["'](?:https?:\/\/www\.importyeti\.com)?\/supplier\/[^"']+["'][^>]*>([\s\S]{3,120}?)<\/a>/gi),
  ];
  for (let i = 0; i < anchorMatches.length; i++) {
    const m = anchorMatches[i];
    const rawName = m[1];
    const tailStart = (m.index ?? 0) + m[0].length;
    const nextAnchorStart = anchorMatches[i + 1]?.index ?? html.length;
    const tailEnd = Math.min(nextAnchorStart, tailStart + 420);
    const rowTail = html.slice(tailStart, tailEnd).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    const shipMatch = rowTail.match(/\b(\d{1,4})\s*(?:sea\s+)?shipments?\b/i);
    const countryMatch = rowTail.match(
      /\b(China|Hong Kong|Taiwan|Vietnam|South Korea|India|Germany|Italy|Poland|Mexico|Canada|Japan|Thailand|Malaysia|Indonesia|Turkey|United Kingdom|France|Netherlands|Spain)\b/i,
    );
    const dateMatch = rowTail.match(/\b(\d{2}\/\d{2}\/20\d{2}|20\d{2}-\d{2}-\d{2})\b/);
    addSupplier(
      rawName,
      countryMatch?.[1] || 'CN',
      shipMatch ? Number(shipMatch[1]) : 1,
      dateMatch ? parseDateIso(dateMatch[1]) : null,
    );
  }

  // 3. Visible text rows under Top Suppliers ("Acme Biotechnology Co., Ltd. ... China ... 14 shipments")
  for (const line of String(text || '').split(/\n+/)) {
    const cleanLine = line.replace(/\s+/g, ' ').trim();
    if (cleanLine.length < 10 || cleanLine.length > 220) continue;
    const rowMatch = cleanLine.match(
      /^([A-Z0-9][A-Za-z0-9\s&.,'()\/-]{3,75}?)\s+(?:in\s+|[-|·]\s+)?(China|Hong Kong|Taiwan|Vietnam|South Korea|India|Germany|Italy|Poland|Mexico|Canada|Japan|Thailand|Malaysia|Indonesia|Turkey|United Kingdom|France|Netherlands|Spain)\b.*?(\d{1,4})\s*(?:sea\s+)?shipments?/i,
    );
    if (rowMatch) {
      const dateMatch = cleanLine.match(/\b(\d{2}\/\d{2}\/20\d{2}|20\d{2}-\d{2}-\d{2})\b/);
      addSupplier(rowMatch[1], rowMatch[2], Number(rowMatch[3]), dateMatch ? parseDateIso(dateMatch[1]) : null);
    }
  }

  const suppliers = [...byKey.values()].sort((a, b) => b.shipments - a.shipments).slice(0, 10);
  return { totalShipments, suppliers, hsCodes };
}

export async function probePublicCustomsIndex(
  pool: pg.Pool,
  workspaceId: string,
  brandId: string,
  brandName: string,
  aliases: string[] = [],
  options: { deepRender?: boolean } = {},
): Promise<number> {
  // Freshness guard: skip paying AIsa customs API if brand already has recent shipments (<30 days)
  const freshShipRow = (
    await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM customs_shipments
       WHERE workspace_id = $1 AND brand_id = $2
         AND created_at > NOW() - INTERVAL '30 days'`,
      [workspaceId, brandId],
    )
  ).rows[0];
  if (!options.deepRender && Number(freshShipRow?.n || 0) > 0) {
    return 0;
  }

  const candidates = [...new Set([brandName, ...aliases].filter((x) => x && x.length >= 3))].slice(0, 2);
  let foundCount = 0;

  // 1. AIsa Global Trade & Customs API FIRST ($0.005/call structured BOL records)
  const aisaKey = await getAisaApiKey(pool, workspaceId);
  if (aisaKey && !isAisaInBalanceCooldown()) {
    for (const name of candidates) {
      const aisaRes = await aisaSearchCustomsShipments(pool, workspaceId, aisaKey, {
        importer: name,
        limit: 8,
      });
      if (aisaRes.reason === 'INSUFFICIENT_BALANCE') break;
      const relevant = aisaRes.rows.filter(
        (r) =>
          doesCustomsConsigneeMatchBrand(r.consignee, brandName, aliases) &&
          isHouseholdCleaningCustomsCargo(r.hsCode, r.productDesc, r.consignee),
      );
      if (relevant.length > 0) {
        const tradingRows = relevant.filter((x) => classifyShipperType(x.shipper) === 'TRADING_CO');
        const primary = tradingRows[0] || relevant[0];
        for (const r of relevant.slice(0, 8)) {
          const st = classifyShipperType(r.shipper);
          const fp = createHash('sha256')
            .update(`${brandId}|${r.shipper.toLowerCase()}|${r.hsCode}|${r.arrivalDate || ''}|${r.sourceRef}`)
            .digest('hex');
          await pool.query(
            `INSERT INTO customs_shipments (
              workspace_id, brand_id, fingerprint, consignee_raw, consignee_normalized,
              shipper_raw, shipper_type, shipper_country, hs_code, product_desc, teu_count, arrival_date, source_ref
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
            ON CONFLICT (workspace_id, fingerprint) DO NOTHING`,
            [
              workspaceId,
              brandId,
              fp,
              r.consignee || name,
              normalizeCompanyName(r.consignee || name),
              r.shipper,
              st,
              r.shipperCountry || 'CN',
              r.hsCode || '3402',
              r.productDesc.slice(0, 280),
              r.teu,
              r.arrivalDate,
              r.sourceRef,
            ],
          );
        }
        await upsertSignal(pool, workspaceId, brandId, {
          signalType: tradingRows.length > 0 ? 'TRADING_CO_IMPORTER' : 'OEM_IMPORTER',
          trustTier: 'STRUCTURED_FACT',
          severityScore: tradingRows.length > 0 ? 25 : 22,
          sampleSize: relevant.length,
          headline:
            tradingRows.length > 0
              ? `AIsa 全球海关提单 API 证实正从外贸中间商 (${primary.shipper}) 进口，命中 ${relevant.length} 票`
              : `AIsa 全球海关提单 API 命中 ${relevant.length} 票洗护海运进口记录（发货方：${primary.shipper}）`,
          summary: `最近到港：${primary.arrivalDate || '近期'}；HS 编码：${primary.hsCode || '3402'}；货描：${primary.productDesc.slice(0, 240)}。`,
          verbatimQuotes: relevant.slice(0, 3).map((r) => ({
            quote: `Consignee: ${r.consignee} | Shipper: ${r.shipper} (${r.shipperCountry}) | HS ${r.hsCode} | ${r.productDesc.slice(0, 140)}`,
            url: '',
          })),
          sourceConnectorType: 'CUSTOMS_BOL_ENGINE',
          sourceUrl: '',
          dedupKey: `aisa-bol:${brandId}`,
        });
        const matchedImporterId = relevant.find((r) => r.importerId)?.importerId;
        if (matchedImporterId && !isAisaInBalanceCooldown()) {
          const domRow = (
            await pool.query<{ normalized_domain: string | null }>('SELECT normalized_domain FROM brands WHERE id = $1', [brandId])
          ).rows[0];
          await enrichBrandWithAisaTradeContacts(pool, workspaceId, aisaKey, brandId, matchedImporterId, domRow?.normalized_domain || '');
        }
        return relevant.length;
      }
    }
  }

  // 2. Public ImportYeti index FALLBACK (free)

  for (const name of candidates) {
    try {
      const hits = await searchSearxng(`site:importyeti.com/company "${name}"`, 5);
      for (const hit of hits) {
        if (!/importyeti\.com\/company\//i.test(hit.url)) continue;
        const snippet = `${hit.title} ${hit.content}`;
        const iyCompanyTitle = hit.title.replace(/\s*[-|–—]\s*ImportYeti.*$/i, '').trim();
        if (iyCompanyTitle && !doesCustomsConsigneeMatchBrand(iyCompanyTitle, brandName, aliases)) continue;
        if (!isHouseholdCleaningCustomsCargo(snippet.match(/\b(340[125](?:\.\d{2})?)\b/)?.[1] || '', snippet, iyCompanyTitle)) continue;

        // Phase 2: When deepRender is requested and CloakBrowser is available, render the full company profile
        if (options.deepRender && isBrowserFetchEnabled()) {
          const rendered = await safeBrowserRender(hit.url, {
            waitUntil: 'domcontentloaded',
            timeoutMs: 22_000,
            settleMs: 3200,
            scrollSteps: 1,
          });
          if (rendered) {
            const parsed = parseImportYetiCompanyPage(rendered.html, rendered.text);
            if (parsed.suppliers.length > 0) {
              for (const sup of parsed.suppliers.slice(0, 8)) {
                const supType = classifyShipperType(sup.supplierName);
                const fp = createHash('sha256')
                  .update(`${brandId}|${hit.url}|${sup.supplierName.toLowerCase()}`)
                  .digest('hex');
                await pool.query(
                  `INSERT INTO customs_shipments (
                    workspace_id, brand_id, fingerprint, consignee_raw, consignee_normalized,
                    shipper_raw, shipper_type, shipper_country, hs_code, product_desc, teu_count, arrival_date, source_ref
                  ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
                  ON CONFLICT (workspace_id, fingerprint) DO NOTHING`,
                  [
                    workspaceId,
                    brandId,
                    fp,
                    name,
                    normalizeCompanyName(name),
                    sup.supplierName,
                    supType,
                    sup.country,
                    sup.hsCode,
                    snippet.slice(0, 280),
                    sup.shipments,
                    sup.lastDate,
                    hit.url,
                  ],
                );
              }

              const tradingSups = parsed.suppliers.filter((s) => classifyShipperType(s.supplierName) === 'TRADING_CO');
              const primarySup = tradingSups[0] || parsed.suppliers[0];
              const totalObserved = parsed.totalShipments ?? parsed.suppliers.reduce((sum, s) => sum + s.shipments, 0);
              const topListText = parsed.suppliers
                .slice(0, 4)
                .map((s) => `${s.supplierName} (${s.country}, ${s.shipments}票${classifyShipperType(s.supplierName) === 'TRADING_CO' ? '/贸易商' : ''})`)
                .join('；');

              await upsertSignal(pool, workspaceId, brandId, {
                signalType: tradingSups.length > 0 ? 'TRADING_CO_IMPORTER' : 'OEM_IMPORTER',
                trustTier: 'STRUCTURED_FACT',
                severityScore: tradingSups.length > 0 ? 25 : 22,
                sampleSize: totalObserved,
                headline:
                  tradingSups.length > 0
                    ? `ImportYeti 深挖证实正从外贸中间商 (${primarySup.supplierName}) 进口，识别 ${parsed.suppliers.length} 家海外供应商`
                    : `ImportYeti 深挖提取 ${parsed.suppliers.length} 家海外供应商（主力：${primarySup.supplierName}，累计 ${totalObserved} 票）`,
                summary: `经 CloakBrowser 完整渲染提取 Top 供应商：${topListText}。HS 编码：${parsed.hsCodes.join(', ') || '3402'}。`,
                verbatimQuotes: parsed.suppliers.slice(0, 3).map((s) => ({
                  quote: `Supplier: ${s.supplierName} (${s.country}) | ${s.shipments} shipments | HS ${s.hsCode}`,
                  url: hit.url,
                })),
                sourceConnectorType: 'CUSTOMS_BOL_ENGINE',
                sourceUrl: hit.url,
                dedupKey: `importyeti:${hit.url}`,
              });

              foundCount += parsed.suppliers.length;
              break;
            }
          }
        }

        const hsMatch = snippet.match(/\b(340[125](?:\.\d{2})?)\b/)?.[1] || '3402';
        const dateMatch = snippet.match(/\b(\d{2}\/\d{2}\/20\d{2})\b/)?.[1];
        let isoDate: string | null = null;
        if (dateMatch) {
          const [mm, dd, yyyy] = dateMatch.split('/');
          isoDate = `${yyyy}-${mm}-${dd}`;
        }
        const supplierMatch =
          snippet.match(/top supplier is ([A-Za-z0-9\s&.,'-]{4,60}?)(?:\.|They|\s*·)/i)?.[1]?.trim() ||
          snippet.match(/supplier\.?\s*([A-Z][A-Za-z0-9\s&.,-]{4,60}?)(?:\s*·|\s*\d+\.)/i)?.[1]?.trim() ||
          'Overseas Supplier (ImportYeti Index)';
        const shipperType = classifyShipperType(supplierMatch);

        const fp = createHash('sha256').update(`${brandId}|${hit.url}|${supplierMatch}`).digest('hex');
        await pool.query(
          `INSERT INTO customs_shipments (
            workspace_id, brand_id, fingerprint, consignee_raw, consignee_normalized,
            shipper_raw, shipper_type, shipper_country, hs_code, product_desc, teu_count, arrival_date, source_ref
          ) VALUES ($1,$2,$3,$4,$5,$6,$7,'CN',$8,$9,1,$10,$11)
          ON CONFLICT (workspace_id, fingerprint) DO NOTHING`,
          [
            workspaceId,
            brandId,
            fp,
            name,
            normalizeCompanyName(name),
            supplierMatch,
            shipperType,
            hsMatch,
            snippet.slice(0, 280),
            isoDate,
            hit.url,
          ],
        );

        await upsertSignal(pool, workspaceId, brandId, {
          signalType: shipperType === 'TRADING_CO' ? 'TRADING_CO_IMPORTER' : 'OEM_IMPORTER',
          trustTier: 'STRUCTURED_FACT',
          severityScore: shipperType === 'TRADING_CO' ? 24 : 21,
          sampleSize: 1,
          headline: `公开提单索引命中美国海运进口记录（${hit.title.replace(/\s*-\s*ImportYeti.*$/i, '')}）`,
          summary: snippet.slice(0, 360),
          verbatimQuotes: [{ quote: snippet.slice(0, 260), url: hit.url }],
          sourceConnectorType: 'CUSTOMS_BOL_ENGINE',
          sourceUrl: hit.url,
          dedupKey: `importyeti:${hit.url}`,
        });
        foundCount++;
        break;
      }
    } catch {
      // best-effort public index lookup
    }
  }
  return foundCount;
}

export async function runCustomsPublicRadar(
  pool: pg.Pool,
  workspaceId: string,
  maxImporters = 10,
): Promise<{
  discovered: number;
  qualified: number;
  excludedGiants: number;
  contactsEnriched: number;
  brandIds: string[];
  errors: string[];
}> {
  const rows: RawCustomsRow[] = [];
  const errors: string[] = [];
  const importerMetaByNorm = new Map<string, { companyId: string; website: string }>();

  // 1. AIsa Global Trade & Customs API FIRST:
  //    Step 1A: `trade.companies.search` (exclude_forwarders=true) finds real US detergent importers with company_id & website;
  //    Step 1B: `trade.companies.id.shipments` fetches each real importer's recent bills of lading & overseas shippers;
  //    Step 1C: `trade.companies.id.contacts` enriches verified purchasing / management / operations emails directly!
  const aisaKey = await getAisaApiKey(pool, workspaceId);
  let usedAisaCustoms = false;
  if (aisaKey && !isAisaInBalanceCooldown()) {
    const companyQueries: Array<{ hsCode?: string; product: string; importerCountry: string }> = [
      { product: 'laundry pods', importerCountry: 'US' },
      { product: 'dishwasher pods', importerCountry: 'US' },
      { product: 'laundry detergent sheets', importerCountry: 'US' },
      { hsCode: '340250', product: 'detergent', importerCountry: 'US' },
    ];
    const seenCompanyIds = new Set<string>();
    const qualifiedCompanies: Array<{ id: string; name: string; website: string; sampleProduct: string }> = [];

    for (const q of companyQueries) {
      if (isAisaInBalanceCooldown() || qualifiedCompanies.length >= maxImporters) break;
      const compRes = await aisaSearchTradeImporters(pool, workspaceId, aisaKey, { ...q, limit: 10 });
      if (compRes.reason === 'INSUFFICIENT_BALANCE') break;
      if (!compRes.ok) continue;

      for (const c of compRes.companies) {
        if (seenCompanyIds.has(c.id)) continue;
        seenCompanyIds.add(c.id);
        if (classifyShipperType(c.name) === 'LOGISTICS') continue;
        if (detectGiantParent(c.name, c.website).isGiant) continue;
        // Skip home-appliance giants (LG/Samsung/Whirlpool/Midea/Haier) & Chinese FBA C/O export shells
        if (
          /\b(lg electronics|samsung electronics|whirlpool|electrolux|midea|haier|bosch home|ge appliances)\b/i.test(c.name) ||
          /\b(c\/o|e-?commerce co\.?\s*ltd|shenzhen|yiwu|wuyi|ningbo|guangzhou|hangzhou|quanzhou|xiamen|dongguan)\b/i.test(c.name)
        ) {
          continue;
        }
        if (
          /\b(needle|sewing|boneless|wings|chicken|meat|machinery|mouse|play stand|furniture|auto parts|refrigerator|oven drawer|washing machine)\b/i.test(
            c.sampleProduct,
          )
        ) {
          continue;
        }
        // Skip gray-market parallel importers of P&G/Unilever/Henkel finished branded goods (Tide/Ariel/Downy/Persil)
        if (/\b(tide|ariel|downy|persil|gain|finish quantum|cascade)\b/i.test(c.sampleProduct)) {
          continue;
        }
        qualifiedCompanies.push({
          id: c.id,
          name: c.name,
          website: c.website,
          sampleProduct: c.sampleProduct,
        });
        if (qualifiedCompanies.length >= maxImporters) break;
      }
    }

    await mapWithConcurrency(qualifiedCompanies, 4, async (comp) => {
      if (isAisaInBalanceCooldown()) return;
      const norm = normalizeCompanyName(comp.name);
      if (norm) importerMetaByNorm.set(norm, { companyId: comp.id, website: comp.website });

      const shipRes = await aisaGetTradeCompanyShipments(pool, workspaceId, aisaKey, comp.id, {
        product: 'detergent',
        limit: 3,
      });
      if (shipRes.reason === 'INSUFFICIENT_BALANCE') return;
      const relevantShips = (shipRes.ok ? shipRes.rows : []).filter((r) =>
        isHouseholdCleaningCustomsCargo(r.hsCode, r.productDesc, r.consignee || comp.name),
      );
      // Never fabricate synthetic China shipment rows when zero verifiable cleaning shipments exist
      if (relevantShips.length > 0) {
        usedAisaCustoms = true;
        for (const r of relevantShips) {
          rows.push({
            ...r,
            consignee: r.consignee || comp.name,
            importerId: comp.id,
            website: comp.website,
          });
        }
      }
    });
  }

  // 2. Public ImportYeti index FALLBACK (runs when AIsa didn't yield enough importers)
  const queries = [
    'site:importyeti.com/company "laundry detergent" "3402"',
    'site:importyeti.com/company "dishwasher" OR "laundry pods" "3402"',
  ];

  if (rows.length < Math.max(4, Math.floor(maxImporters / 2))) {
    for (const q of queries) {
      try {
        const hits = await searchSearxng(q, 10);
        for (const hit of hits) {
          if (!/importyeti\.com\/company\//i.test(hit.url)) continue;
          const companyTitle = hit.title.split(/\s*-\s*(?:company|ImportYeti|\d)/i)[0].trim();
          if (!companyTitle || companyTitle.length < 3 || /^importyeti$/i.test(companyTitle)) continue;
          const snippet = hit.content || '';
          // Skip non-chemical machinery or food records
          if (/\b(needle|sewing|boneless|wings|chicken|meat|machinery|mouse|play stand)\b/i.test(snippet)) continue;
          const hs = snippet.match(/\b(340[125](?:\.\d{2})?)\b/)?.[1] || '3402.90';
          const supplier =
            snippet.match(/top supplier is ([A-Za-z0-9\s&.,'-]{4,60}?)(?:\.|They|\s*·)/i)?.[1]?.trim() ||
            snippet.match(/supplier\.?\s*([A-Z][A-Za-z0-9\s&.,-]{4,55}?)(?:\s*·|\s*\d+\.)/i)?.[1]?.trim() ||
            'Overseas Detergent Supplier';
          rows.push({
            consignee: companyTitle,
            shipper: supplier,
            shipperCountry: 'CN',
            hsCode: hs,
            productDesc: snippet.slice(0, 260),
            teu: 1,
            weightKg: null,
            arrivalDate: null,
            sourceRef: hit.url,
          });
        }
      } catch (e) {
        errors.push(`Customs radar: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  }

  const res = await ingestCustomsRows(pool, workspaceId, rows, {
    sourceRef: usedAisaCustoms ? 'AISA_GLOBAL_TRADE_API' : 'IMPORTYETI_PUBLIC_INDEX',
    resolveDomains: true,
  });

  // Step 1C: Enrich purchasing/management/operations verified contacts via AIsa `trade.companies.id.contacts`
  let contactsEnriched = 0;
  if (aisaKey && !isAisaInBalanceCooldown() && res.affectedBrandIds.length > 0 && importerMetaByNorm.size > 0) {
    const brandRows = (
      await pool.query<{ id: string; normalized_name: string; normalized_domain: string | null; aliases: string[] }>(
        'SELECT id, normalized_name, normalized_domain, aliases FROM brands WHERE workspace_id = $1 AND id = ANY($2::uuid[])',
        [workspaceId, res.affectedBrandIds],
      )
    ).rows;
    await mapWithConcurrency(brandRows, 4, async (b) => {
      if (isAisaInBalanceCooldown()) return;
      const meta =
        importerMetaByNorm.get(b.normalized_name) ||
        (b.aliases || []).map((a) => importerMetaByNorm.get(normalizeCompanyName(a))).find(Boolean);
      if (!meta?.companyId) return;
      const enriched = await enrichBrandWithAisaTradeContacts(
        pool,
        workspaceId,
        aisaKey,
        b.id,
        meta.companyId,
        b.normalized_domain || meta.website,
      );
      contactsEnriched += enriched.contactsUpserted;
    });
  }

  return {
    discovered: rows.length,
    qualified: res.matchedBrands + res.createdBrands,
    excludedGiants: res.excludedGiants,
    contactsEnriched,
    brandIds: res.affectedBrandIds,
    errors,
  };
}

export interface PeerFactoryHuntBuyerSummary {
  brandId: string;
  opportunityId: string | null;
  canonicalName: string;
  domain: string;
  status: string;
  totalScore: number;
  shipmentsCount: number;
  latestDate: string | null;
  sampleProduct: string;
  contacts: Array<{
    fullName: string;
    jobTitle: string;
    email: string;
    deliverability: string;
  }>;
}

function isNonCleaningCustomsNoiseCompany(companyName: string, peerFactoryName = ''): boolean {
  const name = companyName.trim();
  if (!name) return true;
  if (classifyShipperType(name) === 'LOGISTICS') return true;
  // Block obvious non-cleaning vertical companies (food, pet food, ice, machinery, electronics, furniture, etc.)
  if (
    /\b(foods?|bakery|beverage|snacks?|meat|poultry|seafood|dairy|brewery|winery|coffee|pet\s+food|animal\s+feed|ice\b|refrigerat|cold\s+storage|machinery|machine\s+co|electronics|semiconductor|motors?|automotive|apparel|garment|textile|furniture|mattress|construction|steel|aluminum|solar|energy|mining)\b/i.test(
      name,
    )
  ) {
    return true;
  }
  // Block Chinese domestic / export-shell consignees (not overseas brand buyers)
  if (
    /\b(c\/o|e-?commerce co\.?\s*ltd|technology co\.?\s*ltd|trading co\.?\s*ltd|shenzhen|yiwu|wuyi|ningbo|guangzhou|guangdong|zhongshan|foshan|dongguan|hangzhou|zhejiang|jiangsu|shanghai|quanzhou|xiamen|qingdao|suzhou)\b/i.test(
      name,
    )
  ) {
    return true;
  }
  // Block the searched peer factory appearing as its own consignee
  if (peerFactoryName) {
    const normCompany = normalizeCompanyName(name);
    const normPeer = normalizeCompanyName(peerFactoryName);
    if (normCompany && normPeer && (normCompany === normPeer || normCompany.includes(normPeer) || normPeer.includes(normCompany))) {
      return true;
    }
  }
  return false;
}

function isCleaningRelevantCustomsCargo(hsCode: string, desc: string, consignee = ''): boolean {
  return isHouseholdCleaningCustomsCargo(hsCode, desc, consignee);
}

/**
 * Reverse-hunt overseas OEM/ODM buyers directly from a Chinese peer factory's English name
 * via AIsa Global Trade API (`trade.companies.search(trading_with)` + `trade.shipments.search(exporter)` + `trade.companies.id.contacts`).
 */
export async function huntPeerFactoryBuyers(
  pool: pg.Pool,
  workspaceId: string,
  peerFactoryName: string,
  options: { importerCountry?: string; maxBuyers?: number } = {},
): Promise<{
  peerFactory: string;
  discoveredImporters: number;
  qualifiedBuyers: number;
  excludedGiants: number;
  contactsEnriched: number;
  buyers: PeerFactoryHuntBuyerSummary[];
  errors: string[];
}> {
  const cleanPeer = peerFactoryName.trim();
  if (cleanPeer.length < 3) {
    throw new Error('请输入至少 3 个字符的同行中国工厂英文名');
  }
  const aisaKey = await getAisaApiKey(pool, workspaceId);
  if (!aisaKey) {
    throw new Error('未配置 AISA_API_KEY，无法调用 AIsa 全球海关提单反查接口');
  }
  if (isAisaInBalanceCooldown()) {
    throw new Error('当前 AIsa 账户余额不足，请先前往 aisa.one 充值后再试');
  }

  const maxBuyers = Math.max(1, Math.min(15, Number(options.maxBuyers) || 8));
  const importerCountry = (options.importerCountry || '').trim().toUpperCase() || undefined;
  const errors: string[] = [];
  const rows: RawCustomsRow[] = [];
  const importerMetaByNorm = new Map<string, { companyId: string; website: string }>();
  const seenCompanyIds = new Set<string>();
  let filteredNonCleaningCount = 0;

  // Step 1: Reverse search importers trading with this peer factory (`exclude_forwarders: true`)
  const compRes = await aisaSearchTradeImporters(pool, workspaceId, aisaKey, {
    tradingWith: cleanPeer,
    importerCountry,
    limit: maxBuyers + 6,
  });
  if (compRes.reason === 'INSUFFICIENT_BALANCE') {
    throw new Error('AIsa 账户余额不足，请充值后重试');
  }

  const qualifiedCompanies: Array<{ id: string; name: string; website: string; sampleProduct: string }> = [];
  if (compRes.ok) {
    for (const c of compRes.companies) {
      if (seenCompanyIds.has(c.id)) continue;
      seenCompanyIds.add(c.id);
      if (isNonCleaningCustomsNoiseCompany(c.name, cleanPeer)) {
        filteredNonCleaningCount++;
        continue;
      }
      if (detectGiantParent(c.name, c.website).isGiant) continue;
      if (c.sampleProduct && !isCleaningRelevantCustomsCargo('', c.sampleProduct)) {
        filteredNonCleaningCount++;
        continue;
      }
      qualifiedCompanies.push({ id: c.id, name: c.name, website: c.website, sampleProduct: c.sampleProduct });
      if (qualifiedCompanies.length >= maxBuyers) break;
    }
  }

  for (const comp of qualifiedCompanies) {
    if (isAisaInBalanceCooldown()) break;
    const shipRes = await aisaGetTradeCompanyShipments(pool, workspaceId, aisaKey, comp.id, { limit: 5 });
    const relevantShips = (shipRes.ok ? shipRes.rows : []).filter((r) => isCleaningRelevantCustomsCargo(r.hsCode, r.productDesc));

    if (relevantShips.length > 0) {
      const norm = normalizeCompanyName(comp.name);
      if (norm) importerMetaByNorm.set(norm, { companyId: comp.id, website: comp.website });
      for (const r of relevantShips) {
        rows.push({
          ...r,
          consignee: r.consignee || comp.name,
          shipper: r.shipper || cleanPeer,
          importerId: comp.id,
          website: comp.website,
        });
      }
    } else if (comp.sampleProduct && isCleaningRelevantCustomsCargo('', comp.sampleProduct)) {
      const norm = normalizeCompanyName(comp.name);
      if (norm) importerMetaByNorm.set(norm, { companyId: comp.id, website: comp.website });
      rows.push({
        consignee: comp.name,
        shipper: cleanPeer,
        shipperCountry: 'CN',
        hsCode: '3402.90',
        productDesc: comp.sampleProduct,
        teu: 1,
        weightKg: null,
        arrivalDate: null,
        sourceRef: `AISA_PEER_HUNT:${comp.id}`,
        importerId: comp.id,
        website: comp.website,
      });
    } else {
      filteredNonCleaningCount++;
    }
  }

  // Step 2: Supplement with direct `trade.shipments.search(exporter: cleanPeer)` if companies.search had few cleaning matches
  if (!isAisaInBalanceCooldown() && importerMetaByNorm.size < Math.min(3, maxBuyers)) {
    const shipFallback = await aisaSearchCustomsShipments(pool, workspaceId, aisaKey, {
      exporter: cleanPeer,
      importerCountry,
      limit: Math.min(15, maxBuyers * 2),
    });
    if (shipFallback.ok) {
      for (const r of shipFallback.rows) {
        if (isNonCleaningCustomsNoiseCompany(r.consignee, cleanPeer)) {
          filteredNonCleaningCount++;
          continue;
        }
        if (detectGiantParent(r.consignee).isGiant) continue;
        if (!isCleaningRelevantCustomsCargo(r.hsCode, r.productDesc)) {
          filteredNonCleaningCount++;
          continue;
        }
        const norm = normalizeCompanyName(r.consignee);
        if (norm && r.importerId && !importerMetaByNorm.has(norm)) {
          importerMetaByNorm.set(norm, { companyId: r.importerId, website: '' });
        }
        rows.push({
          ...r,
          shipper: r.shipper || cleanPeer,
        });
      }
    }
  }

  if (rows.length === 0) {
    return {
      peerFactory: cleanPeer,
      discoveredImporters: 0,
      qualifiedBuyers: 0,
      excludedGiants: 0,
      contactsEnriched: 0,
      buyers: [],
      errors: [
        filteredNonCleaningCount > 0
          ? `查到的「${cleanPeer}」相关记录经校验均为非洗护/机械/食品/拼箱杂货（已自动剔除 ${filteredNonCleaningCount} 条噪音），请核对工厂准确英文名或拼写`
          : `未在海关提单库中检索到发货方「${cleanPeer}」的洗护类海外买家记录，请尝试换用准确英文名`,
      ],
    };
  }

  const ingested = await ingestCustomsRows(pool, workspaceId, rows, {
    sourceRef: `AISA_PEER_HUNT:${cleanPeer}`,
    resolveDomains: true,
    peerFilter: '',
  });

  // Step 3: Enrich purchasing/management/operations verified emails via AIsa `trade.companies.id.contacts`
  let contactsEnriched = 0;
  const buyers: PeerFactoryHuntBuyerSummary[] = [];

  if (ingested.affectedBrandIds.length > 0) {
    const brandRows = (
      await pool.query<{ id: string; canonical_name: string; normalized_name: string; normalized_domain: string | null; aliases: string[] }>(
        'SELECT id, canonical_name, normalized_name, normalized_domain, aliases FROM brands WHERE workspace_id = $1 AND id = ANY($2::uuid[])',
        [workspaceId, ingested.affectedBrandIds],
      )
    ).rows;

    await mapWithConcurrency(brandRows, 4, async (b) => {
      const meta =
        importerMetaByNorm.get(b.normalized_name) ||
        (b.aliases || []).map((a) => importerMetaByNorm.get(normalizeCompanyName(a))).find(Boolean);
      if (meta?.companyId && !isAisaInBalanceCooldown()) {
        const enriched = await enrichBrandWithAisaTradeContacts(
          pool,
          workspaceId,
          aisaKey,
          b.id,
          meta.companyId,
          b.normalized_domain || meta.website,
        );
        contactsEnriched += enriched.contactsUpserted;
      }

      await recalculateBrandOpportunity(pool, workspaceId, b.id);

      const [refreshedRes, shipAggRes, contactsRes] = await Promise.all([
        pool.query<{
          canonical_name: string;
          normalized_domain: string | null;
          opp_id: string | null;
          status: string | null;
          total_score: number | null;
        }>(
          `SELECT b.canonical_name, b.normalized_domain, o.id AS opp_id, o.status, o.total_score
           FROM brands b
           LEFT JOIN opportunities o ON o.brand_id = b.id AND o.workspace_id = b.workspace_id
           WHERE b.id = $1`,
          [b.id],
        ),
        pool.query<{ cnt: string; latest_date: string | null; sample_product: string | null }>(
          `SELECT count(*)::text AS cnt,
                  max(arrival_date)::text AS latest_date,
                  (SELECT product_desc FROM customs_shipments WHERE brand_id = $1 ORDER BY arrival_date DESC NULLS LAST LIMIT 1) AS sample_product
           FROM customs_shipments WHERE brand_id = $1`,
          [b.id],
        ),
        pool.query<{ full_name: string; job_title: string; email: string; deliverability: string }>(
          `SELECT full_name, job_title, email, deliverability
           FROM contacts
           WHERE workspace_id = $1 AND brand_id = $2
             AND COALESCE(rejected_by_user, FALSE) = FALSE
             AND email <> ''
           ORDER BY (deliverability = 'DELIVERABLE') DESC, confidence_score DESC
           LIMIT 4`,
          [workspaceId, b.id],
        ),
      ]);
      const refreshed = refreshedRes.rows[0];
      const shipAgg = shipAggRes.rows[0];
      const contacts = contactsRes.rows;

      buyers.push({
        brandId: b.id,
        opportunityId: refreshed?.opp_id || null,
        canonicalName: refreshed?.canonical_name || b.canonical_name,
        domain: refreshed?.normalized_domain || '',
        status: refreshed?.status || 'WATCHLIST',
        totalScore: Number(refreshed?.total_score || 0),
        shipmentsCount: Number(shipAgg?.cnt || 0),
        latestDate: shipAgg?.latest_date ? shipAgg.latest_date.slice(0, 10) : null,
        sampleProduct: String(shipAgg?.sample_product || '').slice(0, 140),
        contacts: contacts.map((c) => ({
          fullName: c.full_name,
          jobTitle: c.job_title,
          email: c.email,
          deliverability: c.deliverability,
        })),
      });
    });
  }

  buyers.sort((a, b) => b.contacts.length - a.contacts.length || b.totalScore - a.totalScore);

  return {
    peerFactory: cleanPeer,
    discoveredImporters: importerMetaByNorm.size || buyers.length,
    qualifiedBuyers: buyers.length,
    excludedGiants: ingested.excludedGiants,
    contactsEnriched,
    buyers,
    errors,
  };
}
