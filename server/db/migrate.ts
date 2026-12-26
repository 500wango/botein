import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { EUROPEAN_MARKET_CODES } from '../lib/country-markets.ts';
import { doesCustomsConsigneeMatchBrand, isHouseholdCleaningCustomsCargo } from '../lib/entity-gate.ts';
import { getPool } from './pool.ts';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_WORKSPACE_SLUG = 'lancco';
const DEFAULT_SUPPORTED_MARKETS = [
  ...new Set(['US', 'CA', ...EUROPEAN_MARKET_CODES, 'EG', 'DZ', 'MA', 'TR', 'ID', 'PH', 'MY', 'SG', 'KR']),
];

export async function ensureSchemaAndSeed(pool: pg.Pool = getPool()): Promise<{ workspaceId: string }> {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const ddl = await fs.readFile(schemaPath, 'utf8');
  await pool.query(ddl);

  // Apply the same cargo and identity gates to pre-migration rows, without changing their raw values.
  const legacy = await pool.query(`
    SELECT s.id, s.consignee_raw, s.hs_code, s.product_desc, b.canonical_name, b.aliases
    FROM customs_shipments s JOIN brands b ON b.workspace_id = s.workspace_id AND b.id = s.brand_id
    WHERE s.evidence_state = 'PENDING'`);
  if (legacy.rowCount) {
    const matched = legacy.rows.filter(s =>
      doesCustomsConsigneeMatchBrand(s.consignee_raw, s.canonical_name, s.aliases) &&
      isHouseholdCleaningCustomsCargo(s.hs_code, s.product_desc, s.consignee_raw));
    await pool.query(
      `UPDATE customs_shipments SET evidence_state = CASE WHEN id = ANY($1::uuid[]) THEN 'LEGACY_MATCH' ELSE 'UNMATCHED' END
       WHERE evidence_state = 'PENDING' AND id = ANY($2::uuid[])`,
      [matched.map(s => s.id), legacy.rows.map(s => s.id)],
    );
  }

  // Ensure icp_segment, contacts seniority_role, outreach_messages & mail_accounts columns match v2.2+
  await pool.query(`
    DO $$
    BEGIN
      ALTER TABLE brands DROP CONSTRAINT IF EXISTS brands_icp_segment_check;
      ALTER TABLE brands ADD CONSTRAINT brands_icp_segment_check
        CHECK (icp_segment IN ('A1_NATIVE', 'A2_ADJACENT', 'B_DISTRIBUTOR', 'EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'BELOW_MOQ', 'REJECTED'));
      ALTER TABLE contacts DROP CONSTRAINT IF EXISTS contacts_workspace_id_brand_id_email_linkedin_url_key;
      ALTER TABLE contacts DROP CONSTRAINT IF EXISTS contacts_seniority_role_check;
      ALTER TABLE contacts ADD CONSTRAINT contacts_seniority_role_check
        CHECK (seniority_role IN ('FOUNDER', 'OPS_SUPPLY_CHAIN', 'SOURCING', 'PRODUCT_DEV', 'BUYER', 'WHOLESALE_CHANNEL', 'GENERIC_FALLBACK', 'OTHER_IRRELEVANT'));
      ALTER TABLE outreach_messages ADD COLUMN IF NOT EXISTS generation_mode TEXT NOT NULL DEFAULT 'TEMPLATE_FALLBACK';
      ALTER TABLE outreach_messages ADD COLUMN IF NOT EXISTS generation_error TEXT NOT NULL DEFAULT '';
      ALTER TABLE outreach_messages ADD COLUMN IF NOT EXISTS persona_angle TEXT NOT NULL DEFAULT '';
      ALTER TABLE outreach_messages ADD COLUMN IF NOT EXISTS pitch_language TEXT NOT NULL DEFAULT 'en';
      ALTER TABLE mail_accounts ADD COLUMN IF NOT EXISTS daily_send_limit INTEGER NOT NULL DEFAULT 40;
    END $$;
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_outreach_ws_opp_step
      ON outreach_messages (workspace_id, opportunity_id, channel, step_number);
    CREATE INDEX IF NOT EXISTS idx_opportunities_followup
      ON opportunities (workspace_id, status, next_followup_at)
      WHERE status IN ('SENT', 'FOLLOW_UP_DUE');
    CREATE INDEX IF NOT EXISTS idx_opportunities_ws_status_score
      ON opportunities (workspace_id, status, total_score DESC, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_commercial_signals_brand_sev
      ON commercial_signals (brand_id, severity_score DESC, observed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_brand_skus_brand_obs
      ON brand_skus (brand_id, observed_at DESC);
    CREATE INDEX IF NOT EXISTS idx_customs_shipments_brand_arr
      ON customs_shipments (brand_id, arrival_date DESC NULLS LAST);
    CREATE INDEX IF NOT EXISTS idx_contacts_ws_brand
      ON contacts (workspace_id, brand_id);
    CREATE INDEX IF NOT EXISTS idx_bmr_ws_brand_rank
      ON brand_market_rankings (workspace_id, brand_id, raw_rank ASC);
    CREATE INDEX IF NOT EXISTS idx_source_sync_runs_ws_started
      ON source_sync_runs (workspace_id, started_at DESC);
  `);

  await pool.query(`
    DELETE FROM contacts a USING contacts b
    WHERE a.ctid < b.ctid AND a.workspace_id = b.workspace_id AND a.brand_id = b.brand_id
      AND a.email <> '' AND a.email = b.email;
    DELETE FROM contacts a USING contacts b
    WHERE a.ctid < b.ctid AND a.workspace_id = b.workspace_id AND a.brand_id = b.brand_id
      AND a.linkedin_url <> '' AND a.linkedin_url = b.linkedin_url;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_ws_brand_email
      ON contacts (workspace_id, brand_id, email)
      WHERE email <> '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_ws_brand_linkedin
      ON contacts (workspace_id, brand_id, linkedin_url)
      WHERE linkedin_url <> '';
    CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_ws_brand_name_only
      ON contacts (workspace_id, brand_id, LOWER(TRIM(full_name)))
      WHERE email = '' AND linkedin_url = '';
  `);

  // Ensure default LANCCO workspace exists
  const wsRes = await pool.query<{ id: string }>(
    `INSERT INTO workspaces (name, slug, supported_markets, supported_categories, monthly_api_budget_usd)
     VALUES ($1, $2, $3::text[], ARRAY['LAUNDRY_PODS','DISHWASHER_TABLETS','SCENT_BOOSTERS','LAUNDRY_SHEETS'], 150.0000)
     ON CONFLICT (slug) DO UPDATE SET
       name = CASE WHEN workspaces.name LIKE '%佛山蓝蔻生物科技%' THEN replace(workspaces.name, '佛山蓝蔻生物科技', '佛山朗科生物科技') ELSE workspaces.name END,
       updated_at = workspaces.updated_at
     RETURNING id`,
    ['LANCCO (佛山朗科生物科技)', DEFAULT_WORKSPACE_SLUG, DEFAULT_SUPPORTED_MARKETS],
  );
  const workspaceId = wsRes.rows[0].id;

  // Seed default LANCCO factory profile if missing
  await pool.query(
    `INSERT INTO factory_profiles (
      workspace_id, factory_name, website, monthly_capacity_units,
      supported_markets, prohibited_markets, supported_categories, service_modes,
      certifications, core_advantages
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10)
    ON CONFLICT (workspace_id) DO NOTHING`,
    [
      workspaceId,
      'LANCCO (Foshan) Biotechnology Co., Ltd.',
      'https://lancco.com',
      20_000_000,
      DEFAULT_SUPPORTED_MARKETS,
      [],
      ['LAUNDRY_PODS', 'DISHWASHER_TABLETS', 'SCENT_BOOSTERS', 'LAUNDRY_SHEETS'],
      ['OEM', 'ODM'],
      JSON.stringify([
        { name: 'ISO 22716 / GMPC', cert_no: 'GMPC-FS-2025', expires_at: '2028-12-31', verified: true },
        { name: 'ISO 9001 Quality Management', cert_no: 'ISO9001-LC', expires_at: '2028-06-30', verified: true },
        { name: 'US SDS & Child-Resistant Packaging Test (16 CFR 1700)', cert_no: 'CRP-US-1700', expires_at: '2028-10-01', verified: true },
      ]),
      '20M+ units/month automated multi-chamber water-soluble pod & tablet lines in Foshan; cold-water fast-dissolve PVA film (<15°C), bio-enzyme high-concentration formulas, and 20,000-unit turnkey ODM scents.',
    ],
  );

  // Seed LANCCO's 4 Pain-Matched Solution Cards
  const solutionCards = [
    {
      code: 'SOL_COLD_MULTICHAMBER',
      title: 'LunaSquare 四腔冷水速溶凝珠方案 (<15°C 无胶膜残留)',
      english_pitch_hook: 'in-house 4-chamber cold-water fast-dissolve PVA lines (<15°C residue-free dissolution) starting at 20,000 units',
      target_categories: ['LAUNDRY_PODS'],
      target_signal_types: ['DISSOLUTION_FAILURE', 'SINGLE_CHAMBER_UPGRADE', 'PERFORMANCE_ODOR'],
      target_icp_segments: ['A1_NATIVE', 'B_DISTRIBUTOR'],
      moq_quantity: 20000,
      moq_unit: 'pods',
      lead_time_days: '25-30 days',
      key_specs: {
        chambers: '3-in-1 / 4-in-1 LunaSquare',
        film: 'Cold-water fast-dissolve PVA (<15°C, <45s disintegration)',
        active_matter: '78%-85% bio-enzyme concentrated anhydrous formula',
      },
    },
    {
      code: 'SOL_BARRIER_POUCH',
      title: '高阻隔防潮抗压 + 美规童锁袋/盒包装方案 (治漏液与粘连)',
      english_pitch_hook: 'compression-tested anti-leakage pod sealing paired with ASTM/16 CFR 1700 child-resistant moisture-barrier pouches',
      target_categories: ['LAUNDRY_PODS', 'DISHWASHER_TABLETS'],
      target_signal_types: ['LEAKAGE', 'CLUMPING', 'PACKAGING_DAMAGE', 'COMPLIANCE_RECALL_WINDOW'],
      target_icp_segments: ['A1_NATIVE', 'B_DISTRIBUTOR'],
      moq_quantity: 50000,
      moq_unit: 'pods',
      lead_time_days: '28-35 days',
      key_specs: {
        compression_resistance: '>350N burst pressure per pod',
        packaging: '16 CFR 1700 certified child-resistant zipper pouch / recyclable tub',
        humidity_guard: 'High-MVTR barrier film for summer/coastal transit',
      },
    },
    {
      code: 'SOL_ODM_TURNKEY',
      title: '20,000 粒现成配方快反扩品包 (跨界香氛/家清四件套 ODM)',
      english_pitch_hook: 'turnkey ODM multi-chamber pods, dishwasher tablets, and scent boosters from 20,000 pcs with custom fine-fragrance matching in 25 days',
      target_categories: ['LAUNDRY_PODS', 'DISHWASHER_TABLETS', 'SCENT_BOOSTERS', 'LAUNDRY_SHEETS'],
      target_signal_types: ['ADJACENT_EXPANSION', 'TRADEMARK_FILING', 'CATEGORY_GAP', 'EPA_CERTIFIED', 'TRADE_SHOW_BUYER'],
      target_icp_segments: ['A2_ADJACENT', 'A1_NATIVE'],
      moq_quantity: 20000,
      moq_unit: 'pieces',
      lead_time_days: '20-28 days',
      key_specs: {
        formula_library: '30+ ready-to-launch plant-based & luxury fine-fragrance formulas',
        trial_moq: '20,000 pieces ready-formula / 50,000 custom',
        compliance: 'US SDS + California SB-258 ingredient disclosure ready',
      },
    },
    {
      code: 'SOL_DIRECT_CAPACITY',
      title: '20M+ 粒/月源头工厂直供与二供快反产能 (去中间商/不断货)',
      english_pitch_hook: 'direct Foshan manufacturer capacity (20M+ pods/month, zero trading-company markup) with 28-day backup replenishment',
      target_categories: ['LAUNDRY_PODS', 'DISHWASHER_TABLETS', 'SCENT_BOOSTERS', 'LAUNDRY_SHEETS'],
      target_signal_types: ['TRADING_CO_IMPORTER', 'STOCKOUT_DELAY', 'CUSTOMS_VOLUME_SPIKE', 'OEM_IMPORTER', 'AD_SCALING_MOMENTUM', 'HIRING_SUPPLY_CHAIN', 'AMAZON_NEW_RELEASE_SURGE'],
      target_icp_segments: ['A1_NATIVE', 'B_DISTRIBUTOR'],
      moq_quantity: 100000,
      moq_unit: 'pods',
      lead_time_days: '28-35 days',
      key_specs: {
        monthly_capacity: '20,000,000+ units/month',
        export_terms: 'FOB Shenzhen/Nansha or DDP North America support',
        cost_advantage: '12%-18% direct factory margin vs trading intermediaries',
      },
    },
  ];

  for (const card of solutionCards) {
    await pool.query(
      `INSERT INTO factory_solution_cards (
        workspace_id, code, title, english_pitch_hook, target_categories,
        target_signal_types, target_icp_segments, moq_quantity, moq_unit, lead_time_days, key_specs
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)
      ON CONFLICT (workspace_id, code) DO NOTHING`,
      [
        workspaceId, card.code, card.title, card.english_pitch_hook, card.target_categories,
        card.target_signal_types, card.target_icp_segments, card.moq_quantity, card.moq_unit,
        card.lead_time_days, JSON.stringify(card.key_specs),
      ],
    );
  }

  // Seed Data Source Connectors
  const connectors = [
    {
      type: 'GLOBAL_COUNTRY_POD_RANKINGS',
      name: '全球 63 国洗衣凝珠本土品牌 Top 10–50 聚榜引擎 (Amazon + Google Shopping + 本土商超)',
      layer: 'L1_GLOBAL_RANKING',
      cost_tier: 'HYBRID',
      enabled: true,
      schedule_minutes: 4320,
      config: {
        target_countries: DEFAULT_SUPPORTED_MARKETS,
        rank_min: 10,
        rank_max: 50,
        strict_raw_band: false,
        max_brands_per_country: 12,
      },
    },
    {
      type: 'GOV_CONTRACT_BUYERS',
      name: 'USASpending 联邦招采中标商库 (含 TAA 原产地壁垒 · 默认停用)',
      layer: 'L1_B2B_PROCUREMENT',
      cost_tier: 'FREE',
      enabled: false,
      schedule_minutes: 4320,
      config: { psc_codes: ['7930'], taa_origin_warning: true },
    },
    {
      type: 'EPA_USDA_REGISTRY',
      name: 'EPA Safer Choice 产品名录 / USDA BioPreferred 检索线索',
      layer: 'L1_SEED_COMPLIANCE',
      cost_tier: 'FREE',
      enabled: true,
      schedule_minutes: 10080,
      config: { include_contract_manufactured_flag: true },
    },
    {
      type: 'SHOPIFY_STOREFRONT_PROBE',
      name: 'Shopify / 独立站结构化商品与差评探针',
      layer: 'L1_L3_STOREFRONT',
      cost_tier: 'FREE',
      enabled: true,
      schedule_minutes: 1440,
      config: { parse_products_json: true, parse_reviews_widget: true, detect_adjacent_scent_home: true },
    },
    {
      type: 'SPECIALTY_RETAIL_DIRECTORY',
      name: 'Grove / Thrive 精品环保与高溢价香氛渠道目录',
      layer: 'L1_SEED_RETAIL',
      cost_tier: 'FREE',
      enabled: true,
      schedule_minutes: 4320,
      config: { channels: ['grove', 'thrivemarket', 'target_clean', 'luxury_home_scent'] },
    },
    {
      type: 'USPTO_TRADEMARK_MONITOR',
      name: 'USPTO 美国第 003 类家清/凝珠新申请商标监控',
      layer: 'L1_LEADING_SIGNAL',
      cost_tier: 'FREE',
      enabled: true,
      schedule_minutes: 4320,
      config: { nice_class: '003', keywords: ['laundry pods', 'detergent pacs', 'dishwasher tablets', 'scent booster', 'laundry sheets'] },
    },
    {
      type: 'CUSTOMS_BOL_ENGINE',
      name: '海关海运提单导入 (可选高级扩展 · 非必需)',
      layer: 'L2_SUPPLY_CHAIN',
      cost_tier: 'HYBRID',
      enabled: false,
      schedule_minutes: 2880,
      config: { hs_codes: ['340250', '340220', '340290'], public_index_probe: false },
    },
    {
      type: 'DATAFORSEO_AMAZON',
      name: 'AIsa API (DataForSEO) · Amazon US 榜单销量 + 90天差评痛点',
      layer: 'L3_PAID_SHELF_PAIN',
      cost_tier: 'FUNNEL_PAID',
      enabled: true,
      schedule_minutes: 4320,
      config: { gateway: 'aisa.one', bsr_min: 15, bsr_max: 500, review_lookback_days: 90 },
    },
    {
      type: 'META_AD_LIBRARY_RADAR',
      name: 'Meta Ad Library · 美国活跃广告放量与现金流探针',
      layer: 'L1_LEADING_SIGNAL',
      cost_tier: 'FREE',
      enabled: true,
      schedule_minutes: 2880,
      config: { country: 'US', high_velocity_threshold: 15 },
    },
    {
      type: 'HIRING_INTENT_RADAR',
      name: '北美品牌供应链/包装/新品开发招聘意图雷达 (ATS)',
      layer: 'L1_LEADING_SIGNAL',
      cost_tier: 'FREE',
      enabled: true,
      schedule_minutes: 2880,
      config: { ats_boards: ['greenhouse', 'lever', 'ashby', 'linkedin_jobs'] },
    },
    {
      type: 'TRADE_SHOW_NEW_RELEASES',
      name: '北美行业展会名录 (PLMA/ISSA/NY NOW) & Amazon 新品飙升榜',
      layer: 'L1_SEED_RETAIL',
      cost_tier: 'HYBRID',
      enabled: true,
      schedule_minutes: 4320,
      config: { shows: ['PLMA', 'ISSA', 'NY NOW', 'Cosmoprof'], include_amazon_new_releases: true },
    },
    {
      type: 'CPSC_RECALL_MONITOR',
      name: '美国 CPSC 官方召回 API & 童锁/二氧六环合规换厂预警',
      layer: 'L1_LEADING_SIGNAL',
      cost_tier: 'FREE',
      enabled: true,
      schedule_minutes: 2880,
      config: { cpsc_rest_api: true, monitor_16_cfr_1700: true, monitor_14_dioxane: true },
    },
    {
      type: 'APOLLO_PEOPLE_WATERFALL',
      name: 'Apollo + LinkedIn 高管图谱 · 按规模动态决策人寻址',
      layer: 'L5_DECISION_MAKER',
      cost_tier: 'FUNNEL_PAID',
      enabled: true,
      schedule_minutes: 1440,
      config: { min_lead_score_to_unlock: 50, block_customer_support_emails: true },
    },
    {
      type: 'PROSPEO_EMAIL_FINDER',
      name: 'Prospeo · LinkedIn / 姓名高管邮箱瀑布流二号池',
      layer: 'L5_DECISION_MAKER',
      cost_tier: 'FUNNEL_PAID',
      enabled: false,
      schedule_minutes: 2880,
      config: { waterfall_priority: 2 },
    },
    {
      type: 'HUNTER_DOMAIN_FINDER',
      name: 'Hunter.io · 域名全网邮箱规律与高管名录检索',
      layer: 'L5_DECISION_MAKER',
      cost_tier: 'FUNNEL_PAID',
      enabled: false,
      schedule_minutes: 2880,
      config: { waterfall_priority: 3 },
    },
    {
      type: 'SEC_EDGAR_FORM_D',
      name: 'SEC EDGAR Form D + 站外社媒/PR 高管与寄样总部档案',
      layer: 'L5_DECISION_MAKER',
      cost_tier: 'FREE',
      enabled: true,
      schedule_minutes: 4320,
      config: { exclude_investor_spvs: true, discover_hq_shipping_label: true },
    },
    {
      type: 'ICYPEAS_EMAIL_FINDER',
      name: 'Icypeas · 高性价比精准找邮箱 ($19/月永不过期 · 未找到0扣费)',
      layer: 'L5_DECISION_MAKER',
      cost_tier: 'FUNNEL_PAID',
      enabled: false,
      schedule_minutes: 2880,
      config: { waterfall_priority: 1, pay_only_verified: true },
    },
    {
      type: 'FULLENRICH_WATERFALL',
      name: 'FullEnrich · 25+ 源聚合瀑布流找邮箱 ($29/月 · 未找到0扣费)',
      layer: 'L5_DECISION_MAKER',
      cost_tier: 'FUNNEL_PAID',
      enabled: false,
      schedule_minutes: 2880,
      config: { waterfall_priority: 1, pay_only_verified: true },
    },
    {
      type: 'BOUNCEBAN_CATCHALL_VERIFIER',
      name: 'BounceBan · Catch-All 全收邮局深度实测 ($40买断1万次 · 退信<2%)',
      layer: 'L5_DELIVERABILITY',
      cost_tier: 'FUNNEL_PAID',
      enabled: true,
      schedule_minutes: 1440,
      config: { mode: 'deepverify', catchall_only_after_smtp: true },
    },
    {
      type: 'MILLIONVERIFIER_VALIDATOR',
      name: 'MillionVerifier + DNS MX · 商务邮箱可投递硬核验',
      layer: 'L5_DELIVERABILITY',
      cost_tier: 'FUNNEL_PAID',
      enabled: false,
      schedule_minutes: 1440,
      config: { strict_mx_check: true },
    },
    {
      type: 'EWG_CLEANING_VERIFIED',
      name: 'EWG Healthy Cleaning 认证品牌与无毒家清目录',
      layer: 'L1_SEED_COMPLIANCE',
      cost_tier: 'FREE',
      enabled: true,
      schedule_minutes: 4320,
      config: { categories: ['laundry', 'dishwasher', 'ewg_verified'] },
    },
    {
      type: 'FAIRE_CROWDFUND_RADAR',
      name: 'Faire 批发品牌库 & Kickstarter 众筹新品雷达',
      layer: 'L1_SEED_RETAIL',
      cost_tier: 'FREE',
      enabled: true,
      schedule_minutes: 2880,
      config: { channels: ['faire', 'kickstarter'] },
    },
    {
      type: 'CLEANING_NEWS_FUNDING_RSS',
      name: '家清/日化融资与新品扩张快讯 (Google News RSS)',
      layer: 'L1_LEADING_SIGNAL',
      cost_tier: 'FREE',
      enabled: true,
      schedule_minutes: 1440,
      config: { lookback: 'recent', block_healthcare_noise: true },
    },
  ];

  for (const conn of connectors) {
    await pool.query(
      `INSERT INTO source_connectors (
        workspace_id, connector_type, display_name, layer, cost_tier, enabled, schedule_minutes, config
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb)
      ON CONFLICT (workspace_id, connector_type) DO NOTHING`,
      [
        workspaceId, conn.type, conn.name, conn.layer, conn.cost_tier,
        conn.enabled, conn.schedule_minutes, JSON.stringify(conn.config),
      ],
    );
  }

  // Remove deprecated standalone search connectors (web search now routes via AIsa SerpApi/Smart Search + local SearXNG)
  await pool.query(
    `DELETE FROM source_connectors WHERE workspace_id = $1 AND connector_type IN ('SERPER_SEARCH_ENGINE', 'ANYSEARCH_ENGINE')`,
    [workspaceId],
  );

  // Disable duplicate scheduled paid contact/verifier entries (all route through unified AIsa waterfall)
  await pool.query(
    `UPDATE source_connectors
     SET enabled = FALSE, updated_at = NOW()
     WHERE workspace_id = $1
       AND connector_type IN (
         'PROSPEO_EMAIL_FINDER',
         'HUNTER_DOMAIN_FINDER',
         'ICYPEAS_EMAIL_FINDER',
         'FULLENRICH_WATERFALL',
         'MILLIONVERIFIER_VALIDATOR'
       )
       AND enabled = TRUE`,
    [workspaceId],
  );

  // Upgrade existing workspaces' DATAFORSEO_AMAZON & GLOBAL_COUNTRY_POD_RANKINGS display names & solution card triggers
  await pool.query(
    `UPDATE source_connectors
     SET display_name = '全球 63 国洗衣凝珠本土品牌 Top 10–50 聚榜引擎 (Amazon + Google Shopping + 本土商超)', updated_at = NOW()
     WHERE workspace_id = $1 AND connector_type = 'GLOBAL_COUNTRY_POD_RANKINGS' AND display_name ~ '^全球 [0-9]+ 国' AND display_name NOT LIKE '全球 63 国%'`,
    [workspaceId],
  );
  await pool.query(
    `UPDATE source_connectors
     SET display_name = 'AIsa API (DataForSEO) · Amazon US 榜单销量 + 90天差评痛点', updated_at = NOW()
     WHERE workspace_id = $1 AND connector_type = 'DATAFORSEO_AMAZON' AND display_name LIKE 'DataForSEO%'`,
    [workspaceId],
  );
  await pool.query(
    `UPDATE factory_solution_cards
     SET target_signal_types = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(target_signal_types || ARRAY['COMPLIANCE_RECALL_WINDOW']::text[]) AS x))
     WHERE workspace_id = $1 AND code = 'SOL_BARRIER_POUCH'`,
    [workspaceId],
  );
  await pool.query(
    `UPDATE factory_solution_cards
     SET target_signal_types = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(target_signal_types || ARRAY['TRADE_SHOW_BUYER']::text[]) AS x))
     WHERE workspace_id = $1 AND code = 'SOL_ODM_TURNKEY'`,
    [workspaceId],
  );
  await pool.query(
    `UPDATE factory_solution_cards
     SET target_signal_types = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(target_signal_types || ARRAY['LOCAL_MARKET_TOP_50']::text[]) AS x))
     WHERE workspace_id = $1 AND code IN ('SOL_COLD_MULTICHAMBER', 'SOL_DIRECT_CAPACITY')`,
    [workspaceId],
  );
  await pool.query(
    `UPDATE factory_solution_cards
     SET target_signal_types = (SELECT ARRAY(SELECT DISTINCT x FROM unnest(target_signal_types || ARRAY['AD_SCALING_MOMENTUM','HIRING_SUPPLY_CHAIN','AMAZON_NEW_RELEASE_SURGE','LOCAL_MARKET_TOP_50']::text[]) AS x))
     WHERE workspace_id = $1 AND code = 'SOL_DIRECT_CAPACITY'`,
    [workspaceId],
  );

  return { workspaceId };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  ensureSchemaAndSeed()
    .then(({ workspaceId }) => {
      console.log(`[db:migrate] PostgreSQL 16 v2 schema & LANCCO seed ready (workspace=${workspaceId})`);
      process.exit(0);
    })
    .catch((err) => {
      console.error('[db:migrate] Failed:', err);
      process.exit(1);
    });
}
