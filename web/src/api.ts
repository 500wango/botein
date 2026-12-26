export interface SessionState {
  authenticated: boolean;
  needsSetup: boolean;
  user?: {
    userId: string;
    workspaceId: string;
    username: string;
    displayName: string;
    role: 'OWNER' | 'MEMBER';
  };
  workspace?: {
    id: string;
    name: string;
    slug: string;
    monthly_api_budget_usd: number;
    spent_this_month_usd: number;
  };
}

export interface OpportunityListItem {
  id: string;
  brand_id: string;
  primary_category: string;
  recommended_categories: string[];
  total_score: number;
  icp_fit_score: number;
  supply_openness_score: number;
  timing_signal_score: number;
  reachability_score: number;
  why_now_summary: string;
  status: string;
  primary_source_attribution: string;
  next_followup_at: string | null;
  updated_at: string;
  brand_name: string;
  normalized_domain: string | null;
  website: string;
  icp_segment: string;
  hq_country?: string;
  ranked_country?: string | null;
  local_market_rank?: number | null;
  local_challenger_rank?: number | null;
  local_origin_status?: string | null;
  estimated_monthly_units: number | null;
  storefront_platform: string;
  discovery_sources: string[];
  solution_title: string | null;
  solution_code: string | null;
  sku_count: number;
  shipment_count: number;
  best_contact_status: string | null;
  top_signal_type: string | null;
}

export interface BattlecardDetail {
  opportunity: {
    id: string;
    brand_id: string;
    primary_category: string;
    recommended_categories: string[];
    matched_solution_card_id: string | null;
    total_score: number;
    icp_fit_score: number;
    supply_openness_score: number;
    timing_signal_score: number;
    reachability_score: number;
    score_breakdown: {
      factors?: Array<{ dimension: string; points: number; label: string }>;
      matched_solution_code?: string;
    };
    why_now_summary: string;
    status: string;
    primary_source_attribution: string;
    solution_title: string | null;
    solution_code: string | null;
    english_pitch_hook: string | null;
    moq_quantity: number | null;
    moq_unit: string | null;
    lead_time_days: string | null;
    key_specs: Record<string, string> | null;
  };
  brand: {
    id: string;
    canonical_name: string;
    normalized_domain: string | null;
    website: string;
    aliases: string[];
    parent_company: string;
    icp_segment: string;
    hq_country?: string;
    estimated_monthly_units: number | null;
    estimated_monthly_traffic: number | null;
    storefront_platform: string;
    amazon_store_url: string;
    linkedin_url: string;
    product_categories: string[];
    discovery_sources: string[];
    metadata: Record<string, unknown>;
  };
  skus: Array<{
    id: string;
    channel: string;
    external_sku_id: string;
    category: string;
    title: string;
    pack_count: number | null;
    price_usd: string | null;
    price_per_unit: string | null;
    monthly_bought_badge: string;
    bsr_rank: number | null;
    in_stock: boolean;
    product_url: string;
  }>;
  shipments: Array<{
    id: string;
    consignee_raw: string;
    shipper_raw: string;
    shipper_type: string;
    shipper_country: string;
    hs_code: string;
    product_desc: string;
    teu_count: string | null;
    arrival_date: string | null;
    source_ref: string;
  }>;
  signals: Array<{
    id: string;
    signal_type: string;
    trust_tier: 'STRUCTURED_FACT' | 'AGGREGATED_SIGNAL' | 'INFERRED_HYPOTHESIS';
    severity_score: number;
    sample_size: number;
    headline: string;
    summary: string;
    verbatim_quotes: Array<{ quote?: string; url?: string; date?: string; rating?: number }>;
    source_connector_type: string;
    source_url: string;
    observed_at: string;
  }>;
  contacts: Array<{
    id: string;
    full_name: string;
    job_title: string;
    seniority_role: string;
    email: string;
    deliverability: string;
    linkedin_url: string;
    source_provider: string;
    source_url: string;
    confidence_score?: number;
    tenure_status?: string;
    eligible: boolean;
    preferred_email: boolean;
    verification_notes?: string;
  }>;
  sender_email: string | null;
  messages: Array<{
    id: string;
    contact_id: string | null;
    solution_card_id: string | null;
    step_number: number;
    channel: 'EMAIL' | 'LINKEDIN';
    subject: string;
    body: string;
    fact_citations: Array<{ kind: string; id: string; label: string; excerpt: string }>;
    validation_passed: boolean;
    needs_review: boolean;
    generation_mode?: 'AI' | 'TEMPLATE_FALLBACK';
    generation_error?: string;
    persona_angle?: string;
    pitch_language?: string;
    status: string;
    reply_sentiment: string;
    reply_snippet: string;
    sent_at: string | null;
  }>;
  all_solution_cards: SolutionCard[];
  market_rankings?: BrandMarketRanking[];
  near_matches: Array<{
    id: string;
    canonical_name: string;
    normalized_domain: string | null;
    opportunity_id: string | null;
    sim: number;
  }>;
}

export interface BrandMarketRanking {
  id: string;
  country_code: string;
  category: string;
  raw_rank: number;
  challenger_rank: number;
  presence_score: string | number;
  sku_count: number;
  est_monthly_units: number | null;
  avg_price_local: string | number | null;
  currency: string;
  channel_sources: string[];
  local_origin_status: string;
  evidence_urls: string[];
  observed_at: string;
}

export interface MarketConfigView {
  code: string;
  flag: string;
  name_zh: string;
  name_en: string;
  region:
    | 'NORTH_AMERICA_ANZ'
    | 'EUROPE_WEST_NORTH'
    | 'EUROPE_SOUTH_EAST'
    | 'EAST_ASIA'
    | 'SEA_MENA'
    | 'NORTH_AFRICA'
    | 'LATAM';
  region_label_zh: string;
  currency: string;
  language_code: string;
  language_name_zh: string;
  has_amazon: boolean;
  amazon_domain: string | null;
  pod_keywords: string[];
  local_retail_domains: string[];
  compliance_hook: string;
  ranked_brands: number;
  total_brands: number;
}

export interface SolutionCard {
  id: string;
  code: string;
  title: string;
  english_pitch_hook: string;
  target_categories: string[];
  target_signal_types: string[];
  target_icp_segments: string[];
  moq_quantity: number;
  moq_unit: string;
  lead_time_days: string;
  active: boolean;
}

export interface AisaWalletStatus {
  configured: boolean;
  ok: boolean;
  mcp_ok: boolean;
  key_prefix: string;
  available_usd: number;
  used_today_usd: number | null;
  used_30d_usd: number | null;
  low_balance: boolean;
  error?: string;
}

export interface SourceConnectorView {
  id: string;
  connector_type: string;
  display_name: string;
  layer: string;
  cost_tier: 'FREE' | 'FUNNEL_PAID' | 'HYBRID';
  enabled: boolean;
  schedule_minutes: number;
  env_ready: boolean;
  via_aisa?: boolean;
  has_official_key?: boolean;
  has_saved_credentials: boolean;
  last_sync_at: string | null;
  last_status: string;
  last_error: string;
  stats: {
    discovered_brands: number;
    assisted_brands: number;
    qualified_opps: number;
    emails_sent: number;
    positive_replies: number;
    bounces: number;
    spent_usd: number;
  };
}

export interface SyncRunView {
  id: string;
  connector_type: string;
  trigger_mode: string;
  status: string;
  metrics: Record<string, unknown>;
  error_message: string;
  started_at: string;
  finished_at: string | null;
}

export async function api<T>(path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    ...(init.headers as Record<string, string> | undefined),
  };
  if (init.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(`/api/v2${path}`, {
    ...init,
    headers,
    credentials: 'include',
  });
  const text = await res.text();
  const data = text ? JSON.parse(text) : {};
  if (!res.ok) {
    throw new Error(data.error || `请求失败 (${res.status})`);
  }
  return data as T;
}

export const CATEGORY_ZH: Record<string, string> = {
  LAUNDRY_PODS: '洗衣凝珠',
  DISHWASHER_TABLETS: '洗碗凝珠/块',
  SCENT_BOOSTERS: '留香珠',
  LAUNDRY_SHEETS: '洗衣片',
  ADJACENT_HOME_CARE: '相关家清/香氛',
};

export const SEGMENT_BADGE: Record<string, { label: string; cls: string }> = {
  A1_NATIVE: { label: 'A1 原生在售', cls: 'tag tag-pine' },
  A2_ADJACENT: { label: 'A2 跨界扩品', cls: 'tag tag-ochre' },
  B_DISTRIBUTOR: { label: 'B 进口分销商', cls: 'tag' },
  BELOW_MOQ: { label: '低于起订量', cls: 'tag' },
};

export const SIGNAL_ZH: Record<string, string> = {
  SOURCING_REQUEST: '官网寻源或询价',
  DISSOLUTION_FAILURE: '冷水不溶差评',
  LEAKAGE: '运输漏液差评',
  CLUMPING: '受潮结块差评',
  PACKAGING_DAMAGE: '包装/童锁差评',
  PERFORMANCE_ODOR: '去污/留香反馈',
  STOCKOUT_DELAY: 'SKU 断货信号',
  TRADING_CO_IMPORTER: '提单发货方疑似贸易商',
  CUSTOMS_INDEX_HINT: '海关索引线索',
  USDA_BIOPREFERRED_HINT: 'USDA 检索线索',
  OEM_IMPORTER: '海关海运进口商',
  TRADEMARK_FILING: '003类新注册商标',
  ADJACENT_EXPANSION: '跨界香氛/护理扩品',
  CATEGORY_GAP: '跨品类扩品缺口',
  EPA_CERTIFIED: 'EPA 产品名录',
  EWG_VERIFIED_CLEAN: 'EWG 环保认证',
  FAIRE_WHOLESALE_BRAND: 'Faire B2B 批发在售',
  CROWDFUNDING_LAUNCH: '众筹新品扩产期',
  FUNDING_EXPANSION: '融资与新品扩张快讯',
  AD_SCALING_MOMENTUM: 'Meta 广告库记录',
  HIRING_SUPPLY_CHAIN: '在招供应链/包装岗',
  TRADE_SHOW_BUYER: 'PLMA/ISSA/NY NOW 展会买方',
  AMAZON_NEW_RELEASE_SURGE: 'Amazon 新品榜飙升',
  COMPLIANCE_RECALL_WINDOW: 'CPSC 召回/童锁合规窗口',
  EPA_COMMERCIAL_BUYER: 'EPA 名录零售企业',
  CONTRACT_PO_BUYER: 'USASpending 中标采购商',
  SPECIALTY_RETAIL_STOCKED: '精品/商超渠道在售',
  STOREFRONT_ACTIVE_SKU: '独立站在售核验',
  SEC_FORM_D_EXECUTIVE: 'SEC Form D 高管与总部',
  LOCAL_MARKET_TOP_50: '凝珠样本综合排名前 50',
  LOCAL_MARKET_PRESENCE: '凝珠样本上榜',
};

export const COUNTRY_META: Record<string, { flag: string; nameZh: string; langCode: string; langZh: string }> = {
  US: { flag: '🇺🇸', nameZh: '美国', langCode: 'en', langZh: '英语' },
  CA: { flag: '🇨🇦', nameZh: '加拿大', langCode: 'en', langZh: '英语' },
  AU: { flag: '🇦🇺', nameZh: '澳大利亚', langCode: 'en', langZh: '英语' },
  UK: { flag: '🇬🇧', nameZh: '英国', langCode: 'en', langZh: '英语' },
  DE: { flag: '🇩🇪', nameZh: '德国', langCode: 'de', langZh: '德语' },
  FR: { flag: '🇫🇷', nameZh: '法国', langCode: 'fr', langZh: '法语' },
  NL: { flag: '🇳🇱', nameZh: '荷兰', langCode: 'nl', langZh: '荷兰语' },
  BE: { flag: '🇧🇪', nameZh: '比利时', langCode: 'nl', langZh: '荷语/法语' },
  AT: { flag: '🇦🇹', nameZh: '奥地利', langCode: 'de', langZh: '德语' },
  CH: { flag: '🇨🇭', nameZh: '瑞士', langCode: 'de', langZh: '德语/法语' },
  IE: { flag: '🇮🇪', nameZh: '爱尔兰', langCode: 'en', langZh: '英语' },
  LU: { flag: '🇱🇺', nameZh: '卢森堡', langCode: 'fr', langZh: '法语/德语' },
  MC: { flag: '🇲🇨', nameZh: '摩纳哥', langCode: 'fr', langZh: '法语' },
  LI: { flag: '🇱🇮', nameZh: '列支敦士登', langCode: 'de', langZh: '德语' },
  SE: { flag: '🇸🇪', nameZh: '瑞典', langCode: 'sv', langZh: '瑞典语' },
  NO: { flag: '🇳🇴', nameZh: '挪威', langCode: 'nb', langZh: '挪威语' },
  DK: { flag: '🇩🇰', nameZh: '丹麦', langCode: 'da', langZh: '丹麦语' },
  FI: { flag: '🇫🇮', nameZh: '芬兰', langCode: 'fi', langZh: '芬兰语' },
  IS: { flag: '🇮🇸', nameZh: '冰岛', langCode: 'is', langZh: '冰岛语' },
  EE: { flag: '🇪🇪', nameZh: '爱沙尼亚', langCode: 'et', langZh: '爱沙尼亚语' },
  LV: { flag: '🇱🇻', nameZh: '拉脱维亚', langCode: 'lv', langZh: '拉脱维亚语' },
  LT: { flag: '🇱🇹', nameZh: '立陶宛', langCode: 'lt', langZh: '立陶宛语' },
  IT: { flag: '🇮🇹', nameZh: '意大利', langCode: 'it', langZh: '意大利语' },
  ES: { flag: '🇪🇸', nameZh: '西班牙', langCode: 'es', langZh: '西班牙语' },
  PT: { flag: '🇵🇹', nameZh: '葡萄牙', langCode: 'pt', langZh: '葡萄牙语' },
  GR: { flag: '🇬🇷', nameZh: '希腊', langCode: 'el', langZh: '希腊语' },
  CY: { flag: '🇨🇾', nameZh: '塞浦路斯', langCode: 'el', langZh: '希腊语/英语' },
  MT: { flag: '🇲🇹', nameZh: '马耳他', langCode: 'en', langZh: '英语/马耳他语' },
  SM: { flag: '🇸🇲', nameZh: '圣马力诺', langCode: 'it', langZh: '意大利语' },
  AD: { flag: '🇦🇩', nameZh: '安道尔', langCode: 'es', langZh: '西语/法语' },
  VA: { flag: '🇻🇦', nameZh: '梵蒂冈', langCode: 'it', langZh: '意大利语' },
  PL: { flag: '🇵🇱', nameZh: '波兰', langCode: 'pl', langZh: '波兰语' },
  CZ: { flag: '🇨🇿', nameZh: '捷克', langCode: 'cs', langZh: '捷克语' },
  SK: { flag: '🇸🇰', nameZh: '斯洛伐克', langCode: 'sk', langZh: '斯洛伐克语' },
  HU: { flag: '🇭🇺', nameZh: '匈牙利', langCode: 'hu', langZh: '匈牙利语' },
  RO: { flag: '🇷🇴', nameZh: '罗马尼亚', langCode: 'ro', langZh: '罗马尼亚语' },
  BG: { flag: '🇧🇬', nameZh: '保加利亚', langCode: 'bg', langZh: '保加利亚语' },
  HR: { flag: '🇭🇷', nameZh: '克罗地亚', langCode: 'hr', langZh: '克罗地亚语' },
  SI: { flag: '🇸🇮', nameZh: '斯洛文尼亚', langCode: 'sl', langZh: '斯洛文尼亚语' },
  RS: { flag: '🇷🇸', nameZh: '塞尔维亚', langCode: 'sr', langZh: '塞尔维亚语' },
  BA: { flag: '🇧🇦', nameZh: '波黑', langCode: 'bs', langZh: '波斯尼亚语' },
  ME: { flag: '🇲🇪', nameZh: '黑山', langCode: 'sr', langZh: '黑山语/塞语' },
  MK: { flag: '🇲🇰', nameZh: '北马其顿', langCode: 'mk', langZh: '马其顿语' },
  AL: { flag: '🇦🇱', nameZh: '阿尔巴尼亚', langCode: 'sq', langZh: '阿尔巴尼亚语' },
  UA: { flag: '🇺🇦', nameZh: '乌克兰', langCode: 'uk', langZh: '乌克兰语' },
  MD: { flag: '🇲🇩', nameZh: '摩尔多瓦', langCode: 'ro', langZh: '罗马尼亚语' },
  BY: { flag: '🇧🇾', nameZh: '白俄罗斯', langCode: 'ru', langZh: '俄语' },
  JP: { flag: '🇯🇵', nameZh: '日本', langCode: 'ja', langZh: '日语' },
  KR: { flag: '🇰🇷', nameZh: '韩国', langCode: 'ko', langZh: '韩语' },
  SG: { flag: '🇸🇬', nameZh: '新加坡', langCode: 'en', langZh: '英语' },
  MY: { flag: '🇲🇾', nameZh: '马来西亚', langCode: 'en', langZh: '英语' },
  TH: { flag: '🇹🇭', nameZh: '泰国', langCode: 'th', langZh: '泰语' },
  ID: { flag: '🇮🇩', nameZh: '印度尼西亚', langCode: 'id', langZh: '印尼语' },
  PH: { flag: '🇵🇭', nameZh: '菲律宾', langCode: 'en', langZh: '英语' },
  VN: { flag: '🇻🇳', nameZh: '越南', langCode: 'vi', langZh: '越南语' },
  AE: { flag: '🇦🇪', nameZh: '阿联酋', langCode: 'en', langZh: '英语' },
  SA: { flag: '🇸🇦', nameZh: '沙特', langCode: 'ar', langZh: '阿拉伯语' },
  EG: { flag: '🇪🇬', nameZh: '埃及', langCode: 'ar', langZh: '阿拉伯语' },
  DZ: { flag: '🇩🇿', nameZh: '阿尔及利亚', langCode: 'fr', langZh: '法语/阿语' },
  MA: { flag: '🇲🇦', nameZh: '摩洛哥', langCode: 'fr', langZh: '法语/阿语' },
  TR: { flag: '🇹🇷', nameZh: '土耳其', langCode: 'tr', langZh: '土耳其语' },
  MX: { flag: '🇲🇽', nameZh: '墨西哥', langCode: 'es', langZh: '西班牙语' },
  BR: { flag: '🇧🇷', nameZh: '巴西', langCode: 'pt', langZh: '葡萄牙语' },
  NZ: { flag: '🇳🇿', nameZh: '新西兰', langCode: 'en', langZh: '英语' },
};
