import type pg from 'pg';
import * as XLSX from 'xlsx';
import { CATEGORY_LABELS } from '../config.ts';

export interface OpportunityQueryFilters {
  status?: string;
  segment?: string;
  category?: string;
  signal?: string;
  country?: string;
  has_email?: string;
  q?: string;
}

const SEGMENT_ZH: Record<string, string> = {
  A1_NATIVE: 'A1 原生日化在售',
  A2_ADJACENT: 'A2 跨界扩品品牌',
  B_DISTRIBUTOR: 'B 零售商超/分销渠道',
  BELOW_MOQ: '低于起订量',
  EXCLUDED_GIANT: '已拦截跨国巨头',
  SELF_MANUFACTURER: '已拦截自建工厂',
  REJECTED: '已过滤非目标类目',
};

const STATUS_ZH: Record<string, string> = {
  READY_FOR_BATTLE: '可建联',
  HIGH_FIT_NEEDS_CONTACT: '高潜待补联系人',
  WATCHLIST: '观察队列',
  SENT: '已发信跟进',
  FOLLOW_UP_DUE: '待二次跟进',
  REPLIED: '客户已回复',
  MEETING: '已约沟通',
  SAMPLE: '已申请寄样',
  QUOTATION: '已报价',
  WON: '成交',
  ARCHIVED: '已归档',
  DISQUALIFIED: '已淘汰',
};

const SOURCE_ZH: Record<string, string> = {
  EPA_USDA_REGISTRY: 'EPA 产品名录 / USDA 检索线索',
  EWG_CLEANING_VERIFIED: 'EWG 环保清洁认证目录',
  SPECIALTY_RETAIL_DIRECTORY: 'Vitacost / iHerb / Grove / 零售平台',
  FAIRE_CROWDFUND_RADAR: 'Faire 批发 & Kickstarter 众筹',
  SHOPIFY_STOREFRONT_PROBE: '独立站结构化探针',
  USPTO_TRADEMARK_MONITOR: 'USPTO 第003类商标监控',
  CLEANING_NEWS_FUNDING_RSS: '家清融资与新品快讯 RSS',
  META_AD_LIBRARY_RADAR: 'Meta Ad Library 广告放量探针',
  HIRING_INTENT_RADAR: '北美供应链/包装招聘意图雷达',
  TRADE_SHOW_NEW_RELEASES: '行业展会 (PLMA/ISSA/NY NOW) & Amazon 新品榜',
  CPSC_RECALL_MONITOR: '美国 CPSC 召回与合规预警',
  GLOBAL_COUNTRY_POD_RANKINGS: '全球 63 国洗衣凝珠 Top 10–50 聚榜引擎',
  SEC_EDGAR_FORM_D: 'SEC Form D 政府备案',
  INSTANT_DEEP_DIVE: '即时深挖',
  CUSTOMS_BOL_ENGINE: '海关提单',
  DATAFORSEO_AMAZON: 'AIsa API (DataForSEO) Amazon 货架/差评',
};

/** Build reusable parameterized WHERE clause shared by Inbox listing & export. */
export function buildOpportunitiesFilter(workspaceId: string, filters: OpportunityQueryFilters): {
  whereSql: string;
  params: unknown[];
} {
  const statusFilter = filters.status || 'ACTIVE_BATTLE';
  const segmentFilter = filters.segment || 'ALL';
  const categoryFilter = filters.category || 'ALL';
  const signalFilter = filters.signal || 'ALL';
  const countryFilter = (filters.country || 'ALL').toUpperCase();
  const q = (filters.q || '').trim().toLowerCase();

  const params: unknown[] = [workspaceId];
  const where: string[] = ['o.workspace_id = $1'];

  if (statusFilter === 'ACTIVE_BATTLE') {
    where.push("o.status IN ('READY_FOR_BATTLE', 'HIGH_FIT_NEEDS_CONTACT')");
  } else if (statusFilter === 'FOLLOWUP') {
    where.push("o.status IN ('SENT', 'FOLLOW_UP_DUE', 'REPLIED', 'MEETING', 'SAMPLE', 'QUOTATION')");
  } else if (statusFilter !== 'ALL') {
    params.push(statusFilter);
    where.push(`o.status = $${params.length}`);
  } else {
    where.push("o.status <> 'DISQUALIFIED'");
  }

  if (segmentFilter !== 'ALL') {
    params.push(segmentFilter);
    where.push(`b.icp_segment = $${params.length}`);
  }
  if (categoryFilter !== 'ALL') {
    params.push(categoryFilter);
    where.push(`$${params.length} = ANY(o.recommended_categories)`);
  }
  if (signalFilter !== 'ALL') {
    if (signalFilter === 'ANY_REVIEW_PAIN') {
      where.push(
        `EXISTS (SELECT 1 FROM dossier_signals cs WHERE cs.brand_id = b.id AND cs.workspace_id = o.workspace_id AND cs.signal_type IN ('DISSOLUTION_FAILURE','LEAKAGE','CLUMPING','PACKAGING_DAMAGE','PERFORMANCE_ODOR'))`,
      );
    } else {
      params.push(signalFilter);
      where.push(
        `EXISTS (SELECT 1 FROM dossier_signals cs WHERE cs.brand_id = b.id AND cs.workspace_id = o.workspace_id AND cs.signal_type = $${params.length})`,
      );
    }
  }
  if (countryFilter !== 'ALL') {
    params.push(countryFilter);
    where.push(
      `(UPPER(COALESCE(b.hq_country, 'US')) = $${params.length} OR EXISTS (SELECT 1 FROM brand_market_rankings bmr WHERE bmr.brand_id = b.id AND bmr.workspace_id = o.workspace_id AND UPPER(bmr.country_code) = $${params.length}))`,
    );
  }
  if (filters.has_email === 'dm_verified') {
    where.push(
      `EXISTS (SELECT 1 FROM eligible_contacts c WHERE c.brand_id = b.id AND c.workspace_id = o.workspace_id AND c.tenure_status = 'ACTIVE_CONFIRMED' AND c.email <> '' AND c.deliverability = 'DELIVERABLE' AND c.seniority_role IN ('FOUNDER','OPS_SUPPLY_CHAIN','SOURCING','PRODUCT_DEV','BUYER'))`,
    );
  } else if (filters.has_email === 'true') {
    where.push(
      `EXISTS (SELECT 1 FROM eligible_contacts c WHERE c.brand_id = b.id AND c.workspace_id = o.workspace_id AND c.email <> '' AND c.deliverability IN ('DELIVERABLE','MX_VALID','CATCH_ALL'))`,
    );
  }
  if (q) {
    params.push(`%${q}%`);
    where.push(
      `(LOWER(b.canonical_name) LIKE $${params.length} OR LOWER(COALESCE(b.normalized_domain,'')) LIKE $${params.length} OR LOWER(o.why_now_summary) LIKE $${params.length})`,
    );
  }

  return { whereSql: where.join(' AND '), params };
}

/** Guard CSV/spreadsheet values against formula injection (leading =, +, -, @, tab, cr). */
export function sanitizeSpreadsheetValue(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  const text = String(raw).trim();
  if (!text) return '';
  if (/^[=+\-@\t\r]/.test(text)) {
    return `'${text}`;
  }
  return text;
}

function escapeCsvCell(val: unknown): string {
  const safe = sanitizeSpreadsheetValue(val).replace(/"/g, '""');
  return `"${safe}"`;
}

export interface ExportOpportunityRow {
  opp_id: string;
  brand_id: string;
  brand_name: string;
  normalized_domain: string | null;
  website: string;
  brand_linkedin_url?: string;
  icp_segment: string;
  hq_country?: string;
  local_market_rank?: number | null;
  local_challenger_rank?: number | null;
  local_origin_status?: string | null;
  status: string;
  total_score: number;
  icp_fit_score: number;
  supply_openness_score: number;
  timing_signal_score: number;
  reachability_score: number;
  primary_category: string;
  recommended_categories: string[];
  primary_source_attribution: string;
  discovery_sources: string[];
  storefront_platform: string;
  why_now_summary: string;
  metadata: Record<string, unknown>;
  solution_title: string | null;
  moq_quantity: number | null;
  moq_unit: string | null;
  lead_time_days: string | null;
  updated_at: string;
  contacts: Array<{
    full_name: string;
    job_title: string;
    seniority_role: string;
    email: string;
    deliverability: string;
    linkedin_url: string;
    source_provider: string;
    source_url: string;
  }>;
  signals: Array<{
    signal_type: string;
    trust_tier: string;
    severity_score: number;
    headline: string;
    summary: string;
    verbatim_quotes: Array<{ quote?: string; url?: string }>;
    source_url: string;
  }>;
  skus: Array<{
    channel: string;
    title: string;
    price_usd: string | null;
    pack_count: number | null;
    in_stock: boolean;
    product_url: string;
  }>;
  email_subject: string;
  email_body: string;
  linkedin_body: string;
}

/** Pure formatter turning hydrated opportunity records into Workbook / CSV buffer. */
export function buildOpportunitiesExportBuffer(
  rows: ExportOpportunityRow[],
  format: 'xlsx' | 'csv',
): { buffer: Buffer; contentType: string; filename: string; rowCount: number } {
  const stamp = new Date().toISOString().slice(0, 10);

  const mainSheetRows = rows.map((r) => {
    const meta = (r.metadata || {}) as Record<string, unknown>;
    const usableContacts = r.contacts.filter(
      (c) => !['INVALID', 'CS_BLOCKED'].includes(c.deliverability) && c.seniority_role !== 'OTHER_IRRELEVANT',
    );
    const topContact = usableContacts[0];
    const allContactsSummary = usableContacts
      .slice(0, 5)
      .map((c) => {
        const contactParts = [c.full_name];
        if (c.job_title) contactParts.push(`(${c.job_title})`);
        if (c.email) contactParts.push(`<${c.email}> [${c.deliverability}]`);
        if (c.linkedin_url) contactParts.push(c.linkedin_url);
        return contactParts.join(' ');
      })
      .join('\n');

    const topSignalsText = r.signals
      .slice(0, 3)
      .map((s) => {
        const quote = s.verbatim_quotes?.[0]?.quote ? ` | 原文: ${s.verbatim_quotes[0].quote}` : '';
        return `[${s.signal_type}] ${s.headline}${quote}`;
      })
      .join('\n');

    const sourceUrls = [...new Set(r.signals.map((s) => s.source_url).filter(Boolean))].slice(0, 3).join('\n');
    const skuSample = r.skus
      .slice(0, 3)
      .map((k) => `${k.title}${k.price_usd ? ` ($${Number(k.price_usd).toFixed(2)})` : ''}${!k.in_stock ? ' [缺货]' : ''} ${k.product_url}`)
      .join('\n');

    const categoriesZh = (r.recommended_categories?.length ? r.recommended_categories : [r.primary_category])
      .map((c) => CATEGORY_LABELS[c as keyof typeof CATEGORY_LABELS]?.zh || c)
      .join(' / ');

    const solutionLabel = r.solution_title
      ? `${r.solution_title}${r.moq_quantity ? ` (MOQ ${r.moq_quantity.toLocaleString()} ${r.moq_unit || 'pcs'} · ${r.lead_time_days || ''})` : ''}`
      : '';

    return {
      综合评分: r.total_score,
      线索状态: STATUS_ZH[r.status] || r.status,
      买方画像: SEGMENT_ZH[r.icp_segment] || r.icp_segment,
      目标市场国家: sanitizeSpreadsheetValue(r.hq_country || 'US'),
      凝珠样本综合排名: r.local_market_rank ? `#${r.local_market_rank} (非巨头第 ${r.local_challenger_rank || '?'})` : '',
      本土归属校验: sanitizeSpreadsheetValue(r.local_origin_status || ''),
      品牌与公司名称: sanitizeSpreadsheetValue(r.brand_name),
      SEC备案法定实体: sanitizeSpreadsheetValue(meta.sec_entity_name || ''),
      官网域名: sanitizeSpreadsheetValue(r.normalized_domain || ''),
      官网直链: sanitizeSpreadsheetValue(r.website || (r.normalized_domain ? `https://${r.normalized_domain}` : '')),
      公司LinkedIn主页: sanitizeSpreadsheetValue(r.brand_linkedin_url || ''),
      建站平台: sanitizeSpreadsheetValue(r.storefront_platform || ''),
      发现数据源: [r.primary_source_attribution, ...(r.discovery_sources || [])]
        .filter((v, i, a) => Boolean(v) && a.indexOf(v) === i)
        .map((s) => SOURCE_ZH[s] || s)
        .join(' / '),
      推荐切入品类: sanitizeSpreadsheetValue(categoriesZh),
      匹配工厂方案卡: sanitizeSpreadsheetValue(solutionLabel),
      四维得分_ICP_供应_时机_触达: `${r.icp_fit_score} / ${r.supply_openness_score} / ${r.timing_signal_score} / ${r.reachability_score}`,
      核心商机洞察: sanitizeSpreadsheetValue(r.why_now_summary),
      代表产品与单价: sanitizeSpreadsheetValue(skuSample),
      商业信号与原文摘录: sanitizeSpreadsheetValue(topSignalsText),
      信号出处原文链接: sanitizeSpreadsheetValue(sourceUrls),
      首选联系人: sanitizeSpreadsheetValue(topContact?.full_name || ''),
      联系人职位: sanitizeSpreadsheetValue(topContact?.job_title || ''),
      联系人邮箱: sanitizeSpreadsheetValue(topContact?.email || ''),
      邮箱核验状态: sanitizeSpreadsheetValue(topContact?.deliverability || ''),
      联系人LinkedIn: sanitizeSpreadsheetValue(topContact?.linkedin_url || ''),
      联系人渠道来源: sanitizeSpreadsheetValue(topContact?.source_provider || ''),
      全部有效决策人汇总: sanitizeSpreadsheetValue(allContactsSummary),
      实体寄样总部地址: sanitizeSpreadsheetValue(meta.hq_address || ''),
      企业直拨电话: sanitizeSpreadsheetValue(meta.hq_phone || ''),
      SEC原件链接: sanitizeSpreadsheetValue(meta.sec_filing_url || ''),
      开发信建议标题: sanitizeSpreadsheetValue(r.email_subject),
      开发信正文草稿: sanitizeSpreadsheetValue(r.email_body),
      LinkedIn破冰消息: sanitizeSpreadsheetValue(r.linkedin_body),
      更新时间: r.updated_at ? new Date(r.updated_at).toISOString().slice(0, 10) : '',
    };
  });

  if (format === 'csv') {
    const headers = mainSheetRows.length ? Object.keys(mainSheetRows[0]) : [
      '综合评分', '线索状态', '买方画像', '品牌与公司名称', '官网域名', '官网直链', '公司LinkedIn主页',
      '推荐切入品类', '核心商机洞察', '首选联系人', '联系人邮箱', '邮箱核验状态', '联系人LinkedIn',
      '实体寄样总部地址', '企业直拨电话', '开发信建议标题', '开发信正文草稿',
    ];
    const csvLines = [
      headers.map(escapeCsvCell).join(','),
      ...mainSheetRows.map((row) =>
        headers.map((h) => escapeCsvCell((row as Record<string, unknown>)[h])).join(','),
      ),
    ];
    const buffer = Buffer.from(`\uFEFF${csvLines.join('\r\n')}`, 'utf8');
    return {
      buffer,
      contentType: 'text/csv; charset=utf-8',
      filename: `lancco-botein-opportunities-${stamp}.csv`,
      rowCount: mainSheetRows.length,
    };
  }

  // Multi-sheet XLSX Workbook
  const wb = XLSX.utils.book_new();
  const wsMain = XLSX.utils.json_to_sheet(mainSheetRows);
  wsMain['!cols'] = [
    { wch: 10 }, { wch: 14 }, { wch: 20 }, { wch: 28 }, { wch: 24 },
    { wch: 22 }, { wch: 30 }, { wch: 36 }, { wch: 12 }, { wch: 28 }, { wch: 24 },
    { wch: 32 }, { wch: 20 }, { wch: 48 }, { wch: 42 }, { wch: 48 },
    { wch: 42 }, { wch: 22 }, { wch: 26 }, { wch: 30 }, { wch: 14 },
    { wch: 34 }, { wch: 20 }, { wch: 48 }, { wch: 38 }, { wch: 16 },
    { wch: 40 }, { wch: 36 }, { wch: 60 }, { wch: 46 }, { wch: 12 },
  ];
  XLSX.utils.book_append_sheet(wb, wsMain, '潜在客户总表');

  const contactSheetRows: Array<Record<string, unknown>> = [];
  for (const r of rows) {
    const meta = (r.metadata || {}) as Record<string, unknown>;
    for (const c of r.contacts) {
      if (['INVALID', 'CS_BLOCKED'].includes(c.deliverability) || c.seniority_role === 'OTHER_IRRELEVANT') continue;
      contactSheetRows.push({
        品牌与公司名称: sanitizeSpreadsheetValue(r.brand_name),
        官网域名: sanitizeSpreadsheetValue(r.normalized_domain || ''),
        综合评分: r.total_score,
        姓名: sanitizeSpreadsheetValue(c.full_name),
        职位: sanitizeSpreadsheetValue(c.job_title),
        角色层级: sanitizeSpreadsheetValue(c.seniority_role),
        商务邮箱: sanitizeSpreadsheetValue(c.email),
        投递核验: sanitizeSpreadsheetValue(c.deliverability),
        LinkedIn主页: sanitizeSpreadsheetValue(c.linkedin_url),
        获取渠道: sanitizeSpreadsheetValue(c.source_provider),
        出处原文链接: sanitizeSpreadsheetValue(c.source_url),
        寄样总部地址: sanitizeSpreadsheetValue(meta.hq_address || ''),
        公司直拨电话: sanitizeSpreadsheetValue(meta.hq_phone || ''),
      });
    }
  }
  const wsContacts = XLSX.utils.json_to_sheet(
    contactSheetRows.length ? contactSheetRows : [{ 提示: '当前导出条件下暂无已核验联系人线索' }],
  );
  wsContacts['!cols'] = [
    { wch: 26 }, { wch: 22 }, { wch: 10 }, { wch: 22 }, { wch: 28 },
    { wch: 18 }, { wch: 30 }, { wch: 14 }, { wch: 36 }, { wch: 24 },
    { wch: 42 }, { wch: 38 }, { wch: 16 },
  ];
  XLSX.utils.book_append_sheet(wb, wsContacts, '决策人与寄样明细');

  const evidenceSheetRows: Array<Record<string, unknown>> = [];
  for (const r of rows) {
    for (const s of r.signals) {
      evidenceSheetRows.push({
        品牌与公司名称: sanitizeSpreadsheetValue(r.brand_name),
        官网域名: sanitizeSpreadsheetValue(r.normalized_domain || ''),
        信号类型: sanitizeSpreadsheetValue(s.signal_type),
        可信等级: sanitizeSpreadsheetValue(s.trust_tier),
        严重度得分: s.severity_score,
        信号摘要: sanitizeSpreadsheetValue(s.headline),
        详述: sanitizeSpreadsheetValue(s.summary),
        官方或商品原文摘录: sanitizeSpreadsheetValue(s.verbatim_quotes?.map((q) => q.quote).filter(Boolean).join(' | ') || ''),
        直达原文链接: sanitizeSpreadsheetValue(s.source_url),
      });
    }
  }
  const wsEvidence = XLSX.utils.json_to_sheet(
    evidenceSheetRows.length ? evidenceSheetRows : [{ 提示: '暂无商业信号明细' }],
  );
  wsEvidence['!cols'] = [
    { wch: 26 }, { wch: 22 }, { wch: 22 }, { wch: 16 }, { wch: 10 },
    { wch: 42 }, { wch: 52 }, { wch: 58 }, { wch: 48 },
  ];
  XLSX.utils.book_append_sheet(wb, wsEvidence, '出处证据与原文');

  const out = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
  return {
    buffer: Buffer.isBuffer(out) ? out : Buffer.from(out),
    contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    filename: `lancco-botein-opportunities-${stamp}.xlsx`,
    rowCount: mainSheetRows.length,
  };
}

/** Query filtered opportunities with full contacts, signals, SKUs & outreach pitches and export XLSX/CSV. */
export async function exportWorkspaceOpportunities(
  pool: pg.Pool,
  workspaceId: string,
  filters: OpportunityQueryFilters,
  format: 'xlsx' | 'csv' = 'xlsx',
): Promise<{ buffer: Buffer; contentType: string; filename: string; rowCount: number }> {
  const { whereSql, params } = buildOpportunitiesFilter(workspaceId, filters);

  const sql = `
    WITH export_messages AS NOT MATERIALIZED (
      SELECT m.* FROM outreach_messages m WHERE m.workspace_id = $1
        AND NOT EXISTS (SELECT 1 FROM drafts_needing_review r WHERE r.id = m.id)
        AND (m.contact_id IS NULL OR EXISTS (SELECT 1 FROM eligible_contacts c WHERE c.id = m.contact_id AND c.workspace_id = m.workspace_id))
    )
    SELECT
      o.id AS opp_id,
      o.brand_id,
      b.canonical_name AS brand_name,
      b.normalized_domain,
      b.website,
      b.linkedin_url AS brand_linkedin_url,
      b.icp_segment,
      b.hq_country,
      (SELECT bmr.raw_rank FROM brand_market_rankings bmr WHERE bmr.brand_id = b.id AND bmr.workspace_id = o.workspace_id ORDER BY bmr.raw_rank ASC LIMIT 1) AS local_market_rank,
      (SELECT bmr.challenger_rank FROM brand_market_rankings bmr WHERE bmr.brand_id = b.id AND bmr.workspace_id = o.workspace_id ORDER BY bmr.raw_rank ASC LIMIT 1) AS local_challenger_rank,
      (SELECT bmr.local_origin_status FROM brand_market_rankings bmr WHERE bmr.brand_id = b.id AND bmr.workspace_id = o.workspace_id ORDER BY bmr.raw_rank ASC LIMIT 1) AS local_origin_status,
      o.status,
      o.total_score,
      o.icp_fit_score,
      o.supply_openness_score,
      o.timing_signal_score,
      o.reachability_score,
      o.primary_category,
      o.recommended_categories,
      o.primary_source_attribution,
      b.discovery_sources,
      b.storefront_platform,
      o.why_now_summary,
      b.metadata,
      sc.title AS solution_title,
      sc.moq_quantity,
      sc.moq_unit,
      sc.lead_time_days,
      o.updated_at,
      COALESCE(
        (SELECT json_agg(c)
         FROM (
           SELECT full_name, job_title, seniority_role, email, deliverability, linkedin_url, source_provider, source_url
           FROM eligible_contacts WHERE brand_id = b.id AND workspace_id = o.workspace_id
           ORDER BY preferred_email DESC, (tenure_status = 'ACTIVE_CONFIRMED') DESC, (deliverability = 'DELIVERABLE') DESC,
                    (email <> '') DESC, (seniority_role IN ('SOURCING','BUYER')) DESC, (linkedin_url <> '') DESC, confidence_score DESC, created_at ASC
         ) c),
        '[]'::json
      ) AS contacts,
      COALESCE(
        (SELECT json_agg(s)
         FROM (
           SELECT signal_type, trust_tier, severity_score, headline, summary, verbatim_quotes, source_url
           FROM dossier_signals WHERE brand_id = b.id AND workspace_id = o.workspace_id
           ORDER BY severity_score DESC, observed_at DESC
           LIMIT 5
         ) s),
        '[]'::json
      ) AS signals,
      COALESCE(
        (SELECT json_agg(k)
         FROM (
           SELECT channel, title, price_usd, pack_count, in_stock, product_url
           FROM dossier_skus WHERE brand_id = b.id AND workspace_id = o.workspace_id
           ORDER BY observed_at DESC
           LIMIT 5
         ) k),
        '[]'::json
      ) AS skus,
      COALESCE(
        (SELECT m.subject FROM export_messages m WHERE m.opportunity_id = o.id AND m.channel = 'EMAIL' ORDER BY m.step_number ASC LIMIT 1),
        ''
      ) AS email_subject,
      COALESCE(
        (SELECT m.body FROM export_messages m WHERE m.opportunity_id = o.id AND m.channel = 'EMAIL' ORDER BY m.step_number ASC LIMIT 1),
        ''
      ) AS email_body,
      COALESCE(
        (SELECT m.body FROM export_messages m WHERE m.opportunity_id = o.id AND m.channel = 'LINKEDIN' ORDER BY m.step_number ASC LIMIT 1),
        ''
      ) AS linkedin_body
    FROM opportunities o
    JOIN brands b ON b.id = o.brand_id AND b.workspace_id = o.workspace_id
    LEFT JOIN factory_solution_cards sc ON sc.id = o.matched_solution_card_id
    WHERE ${whereSql}
    ORDER BY o.total_score DESC, o.updated_at DESC
    LIMIT 500`;

  const res = await pool.query<ExportOpportunityRow>(sql, params);
  return buildOpportunitiesExportBuffer(res.rows, format);
}
