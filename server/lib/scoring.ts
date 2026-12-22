import type pg from 'pg';
import { TtlLruCache } from './concurrency.ts';
import type { IcpSegment } from './entity-gate.ts';

const wsScoringMetaCache = new TtlLruCache<
  string,
  {
    supportedMarkets: string[];
    prohibitedMarkets: string[];
    cards: Array<{
      id: string;
      code: string;
      target_categories: string[];
      target_signal_types: string[];
      target_icp_segments: string[];
    }>;
  }
>(64, 30_000);

export function clearScoringMetaCache(workspaceId?: string): void {
  if (workspaceId) wsScoringMetaCache.delete(workspaceId);
  else wsScoringMetaCache.clear();
}

export interface ScoreFactor {
  dimension: 'ICP_FIT' | 'SUPPLY_OPENNESS' | 'TIMING_SIGNAL' | 'REACHABILITY';
  points: number;
  label: string;
}

export interface OpportunityScoreResult {
  totalScore: number;
  icpFitScore: number;
  supplyOpennessScore: number;
  timingSignalScore: number;
  reachabilityScore: number;
  primaryCategory: string;
  recommendedCategories: string[];
  matchedSolutionCardId: string | null;
  matchedSolutionCode: string | null;
  whyNowSummary: string;
  targetStatus: string;
  primarySourceAttribution: string;
  factors: ScoreFactor[];
}

const ENGAGED_STATUSES = new Set([
  'SENT', 'FOLLOW_UP_DUE', 'REPLIED', 'MEETING', 'SAMPLE', 'QUOTATION', 'WON', 'LOST',
]);

export async function recalculateBrandOpportunity(
  pool: Pick<pg.Pool, 'query'>,
  workspaceId: string,
  brandId: string,
): Promise<OpportunityScoreResult | null> {
  const [brandRes, skusRes, sigRes, shipRes, contactRes, rankingsRes, cachedWsMeta] = await Promise.all([
    pool.query<{
      id: string;
      canonical_name: string;
      icp_segment: IcpSegment;
      exclusion_reason: string;
      hq_country: string;
      estimated_headcount: number | null;
      estimated_monthly_units: number | null;
      estimated_monthly_traffic: number | null;
      storefront_platform: string;
      product_categories: string[];
      discovery_sources: string[];
      first_seen_source: string;
      normalized_domain: string | null;
      amazon_store_url: string;
      metadata: Record<string, unknown> | null;
    }>(
      `SELECT id, canonical_name, icp_segment, exclusion_reason, hq_country, estimated_headcount,
              estimated_monthly_units, estimated_monthly_traffic, storefront_platform,
              product_categories, discovery_sources, first_seen_source, normalized_domain, amazon_store_url, metadata
       FROM brands WHERE id = $1 AND workspace_id = $2`,
      [brandId, workspaceId],
    ),
    pool.query<{
      id: string;
      channel: string;
      category: string;
      title: string;
      price_usd: string | null;
      price_per_unit: string | null;
      monthly_bought_badge: string;
      bsr_rank: number | null;
      in_stock: boolean;
      review_count: number | null;
    }>(
      `SELECT id, channel, category, title, price_usd, price_per_unit, monthly_bought_badge, bsr_rank, in_stock, review_count
       FROM brand_skus WHERE workspace_id = $1 AND brand_id = $2 ORDER BY observed_at DESC`,
      [workspaceId, brandId],
    ),
    pool.query<{
      id: string;
      signal_type: string;
      trust_tier: string;
      severity_score: number;
      headline: string;
      source_connector_type: string;
      observed_at: string;
    }>(
      `SELECT id, signal_type, trust_tier, severity_score, headline, source_connector_type, observed_at
       FROM commercial_signals WHERE workspace_id = $1 AND brand_id = $2
       ORDER BY severity_score DESC, observed_at DESC`,
      [workspaceId, brandId],
    ),
    pool.query<{
      id: string;
      shipper_type: string;
      shipper_raw: string;
      teu_count: string;
      arrival_date: string | null;
    }>(
      `SELECT id, shipper_type, shipper_raw, teu_count, arrival_date
       FROM customs_shipments WHERE workspace_id = $1 AND brand_id = $2
       ORDER BY arrival_date DESC NULLS LAST`,
      [workspaceId, brandId],
    ),
    pool.query<{
      id: string;
      full_name: string;
      deliverability: string;
      seniority_role: string;
      job_title: string;
      email: string;
      linkedin_url: string;
      confidence_score: number;
      tenure_status: string;
    }>(
      `SELECT id, full_name, deliverability, seniority_role, job_title, email, linkedin_url,
              COALESCE(confidence_score, 50) AS confidence_score,
              COALESCE(tenure_status, 'UNCONFIRMED') AS tenure_status
       FROM contacts
       WHERE workspace_id = $1 AND brand_id = $2 AND COALESCE(rejected_by_user, FALSE) = FALSE`,
      [workspaceId, brandId],
    ),
    pool.query<{
      country_code: string;
      raw_rank: number;
      challenger_rank: number;
      sku_count: number;
      local_origin_status: string;
      channel_sources: string[];
    }>(
      `SELECT country_code, raw_rank, challenger_rank, sku_count, local_origin_status, channel_sources
       FROM brand_market_rankings WHERE workspace_id = $1 AND brand_id = $2
       ORDER BY raw_rank ASC`,
      [workspaceId, brandId],
    ),
    (async () => {
      const hit = wsScoringMetaCache.get(workspaceId);
      if (hit) return hit;
      const [wsRes, fpRes, cardsRes] = await Promise.all([
        pool.query<{ supported_markets: string[] }>('SELECT supported_markets FROM workspaces WHERE id = $1', [workspaceId]),
        pool.query<{ prohibited_markets: string[] }>('SELECT prohibited_markets FROM factory_profiles WHERE workspace_id = $1', [workspaceId]).catch(() => ({ rows: [] as Array<{ prohibited_markets: string[] }> })),
        pool.query<{
          id: string;
          code: string;
          target_categories: string[];
          target_signal_types: string[];
          target_icp_segments: string[];
        }>(
          `SELECT id, code, target_categories, target_signal_types, target_icp_segments
           FROM factory_solution_cards WHERE workspace_id = $1 AND active = TRUE
           ORDER BY created_at ASC, code ASC`,
          [workspaceId],
        ),
      ]);
      const meta = {
        supportedMarkets: (wsRes.rows[0]?.supported_markets || ['US', 'CA']).map((m) => m.toUpperCase()),
        prohibitedMarkets: (fpRes.rows[0]?.prohibited_markets || []).map((m) => m.toUpperCase()),
        cards: cardsRes.rows,
      };
      wsScoringMetaCache.set(workspaceId, meta);
      return meta;
    })(),
  ]);

  const brand = brandRes.rows[0];
  if (!brand) return null;

  const { supportedMarkets, prohibitedMarkets, cards } = cachedWsMeta;
  const skus = skusRes.rows;
  const signals = sigRes.rows;
  const shipments = shipRes.rows;
  const contacts = contactRes.rows;
  const rankings = rankingsRes.rows;

  const factors: ScoreFactor[] = [];

  // Hard Exclusion Gate
  if (brand.icp_segment === 'EXCLUDED_GIANT' || brand.icp_segment === 'SELF_MANUFACTURER' || brand.icp_segment === 'REJECTED') {
    const reason =
      brand.exclusion_reason ||
      (brand.icp_segment === 'EXCLUDED_GIANT'
        ? '命中跨国日化巨头排除规则'
        : brand.icp_segment === 'SELF_MANUFACTURER'
          ? '品牌自有生产工厂/同业代工厂，非 OEM/ODM 采购客户'
          : '已手工排除');
    await upsertOpportunityRow(pool, workspaceId, brandId, {
      totalScore: 0,
      icpFitScore: 0,
      supplyOpennessScore: 0,
      timingSignalScore: 0,
      reachabilityScore: 0,
      primaryCategory: brand.product_categories[0] || 'LAUNDRY_PODS',
      recommendedCategories: brand.product_categories.length ? brand.product_categories : ['LAUNDRY_PODS'],
      matchedSolutionCardId: null,
      matchedSolutionCode: null,
      whyNowSummary: reason,
      targetStatus: 'DISQUALIFIED',
      primarySourceAttribution: brand.first_seen_source || brand.discovery_sources[0] || 'UNKNOWN',
      factors: [{ dimension: 'ICP_FIT', points: 0, label: reason }],
    }, reason);
    // Clean up unsent DRAFT outreach messages for disqualified entities
    await pool.query(
      `DELETE FROM outreach_messages
       WHERE workspace_id = $1 AND status = 'DRAFT'
         AND opportunity_id IN (SELECT id FROM opportunities WHERE workspace_id = $1 AND brand_id = $2)`,
      [workspaceId, brandId],
    );
    return null;
  }

  // 1. Dimension 1: ICP & Volume Fit (0-30)
  let icpScore = 0;
  const estUnits = brand.estimated_monthly_units || 0;
  const hasEpaOrRetail = signals.some((s) => ['EPA_CERTIFIED', 'EPA_COMMERCIAL_BUYER', 'SPECIALTY_RETAIL_STOCKED'].includes(s.signal_type));
  const hasContractPo = signals.some((s) => s.signal_type === 'CONTRACT_PO_BUYER');
  const hasTrademark = signals.some((s) => s.signal_type === 'TRADEMARK_FILING');
  const totalTeu = shipments.reduce((acc, s) => acc + (Number(s.teu_count) || 1), 0);
  const topRanking = rankings[0] || null;
  const hasLocalTop50 = Boolean(topRanking && topRanking.raw_rank <= 50) || signals.some((s) => s.signal_type === 'LOCAL_MARKET_TOP_50');

  if (topRanking && topRanking.local_origin_status !== 'CROSS_BORDER_WHITE_LABEL' && topRanking.raw_rank <= 50) {
    const pts = topRanking.local_origin_status === 'VERIFIED_LOCAL' ? 28 : 26;
    icpScore += pts;
    factors.push({
      dimension: 'ICP_FIT',
      points: pts,
      label: `${topRanking.country_code} 洗衣凝珠榜 #${topRanking.raw_rank}（本土第 ${topRanking.challenger_rank} · ${topRanking.sku_count} 个凝珠 SKU 在售）`,
    });
  } else if (estUnits >= 1000 && estUnits <= 500000) {
    const pts = estUnits > 60000 ? 29 : 28;
    icpScore += pts;
    factors.push({ dimension: 'ICP_FIT', points: pts, label: `月销体量估算 ~${estUnits.toLocaleString()} 件，契合 2万–50万粒起订区间` });
  } else if (totalTeu >= 2) {
    icpScore += 27;
    factors.push({ dimension: 'ICP_FIT', points: 27, label: `海运提单累计 ${totalTeu.toFixed(1)} TEU，具备明确柜量采购力` });
  } else if (hasContractPo) {
    icpScore += 26;
    factors.push({ dimension: 'ICP_FIT', points: 26, label: 'USAspending 实锤洗涤剂/凝珠招采中标主体，具备持续大宗履约需求' });
  } else if (brand.icp_segment === 'B_DISTRIBUTOR') {
    icpScore += 25;
    factors.push({ dimension: 'ICP_FIT', points: 25, label: 'B2B 商业分销 / 餐饮酒店供应 / 连锁渠道买方，天然集采体量' });
  } else if (brand.icp_segment === 'A2_ADJACENT' && skus.length >= 3) {
    icpScore += 22;
    factors.push({ dimension: 'ICP_FIT', points: 22, label: `成熟跨界香氛/家居品牌 (${skus.length} 个在售 SKU)，匹配 2万粒 ODM 快反扩品` });
  } else if (hasEpaOrRetail && skus.length > 0) {
    icpScore += 24;
    factors.push({ dimension: 'ICP_FIT', points: 24, label: '入驻北美主流零售渠道/EPA 家用合规清单，具备真实零售出货体量' });
  } else if (hasEpaOrRetail) {
    icpScore += 19;
    factors.push({ dimension: 'ICP_FIT', points: 19, label: '已在 Vitacost / iHerb / Grove / EPA 零售体系核实上架，待补全在售 SKU' });
  } else if (brand.storefront_platform === 'SHOPIFY' && skus.length >= 2) {
    icpScore += 22;
    factors.push({ dimension: 'ICP_FIT', points: 22, label: `活跃独立站 D2C 品牌 (${skus.length} 个目标品类 SKU 在架)` });
  } else if (hasTrademark) {
    icpScore += 20;
    factors.push({ dimension: 'ICP_FIT', points: 20, label: 'USPTO Class 003 真实商标主体，筹备新品阶段' });
  } else if ((brand.estimated_monthly_traffic || 0) >= 10000 || skus.length >= 1) {
    icpScore += 17;
    factors.push({ dimension: 'ICP_FIT', points: 17, label: '具备公开在售产品或独立站基础流量' });
  } else {
    icpScore += 10;
    factors.push({ dimension: 'ICP_FIT', points: 10, label: '初步线索实体，待进一步产品与渠道充实' });
  }

  const hqCountry = (brand.hq_country || 'US').toUpperCase();
  const brandCountries = new Set<string>([hqCountry, ...rankings.map((r) => r.country_code.toUpperCase())]);
  const inProhibitedMarket = prohibitedMarkets.length > 0 && [...brandCountries].every((c) => prohibitedMarkets.includes(c));
  const inSupportedMarket = supportedMarkets.length === 0 || [...brandCountries].some((c) => supportedMarkets.includes(c));
  if (inProhibitedMarket) {
    const penalty = Math.min(20, icpScore);
    icpScore -= penalty;
    factors.push({
      dimension: 'ICP_FIT',
      points: -penalty,
      label: `位于工厂禁运/禁售市场 (${hqCountry})，大幅降权`,
    });
  } else if (!inSupportedMarket && hqCountry) {
    const penalty = Math.min(12, Math.max(0, icpScore - 4));
    icpScore -= penalty;
    factors.push({
      dimension: 'ICP_FIT',
      points: -penalty,
      label: `非当前激活目标市场 (${hqCountry} ∉ ${supportedMarkets.join('/')})，优先级降权`,
    });
  }
  icpScore = Math.max(0, Math.min(30, icpScore));

  // 2. Dimension 2: Supply Chain Openness (0-25)
  let supplyScore = 0;
  const hasTradingImporter = shipments.some((s) => s.shipper_type === 'TRADING_CO');
  const hasFactoryImporter = shipments.some((s) => ['FACTORY', 'UNKNOWN', 'LOGISTICS'].includes(s.shipper_type));
  const factoryAuditedClear = brand.metadata?.factory_audit_status === 'CLEAR_NO_OWN_FACTORY';
  const hasRetailChannelProof = signals.some((s) =>
    ['SPECIALTY_RETAIL_STOCKED', 'EPA_CERTIFIED', 'EPA_COMMERCIAL_BUYER', 'TRADEMARK_FILING', 'EWG_VERIFIED_CLEAN', 'FAIRE_WHOLESALE_BRAND', 'LOCAL_MARKET_TOP_50'].includes(
      s.signal_type,
    ),
  );

  if (hasTradingImporter) {
    supplyScore = 25;
    factors.push({ dimension: 'SUPPLY_OPENNESS', points: 25, label: '提单证实正从外贸中间商进口，源头工厂直供替换空间极高' });
  } else if (hasFactoryImporter && shipments.length > 0) {
    supplyScore = 22;
    factors.push({ dimension: 'SUPPLY_OPENNESS', points: 22, label: `海运提单命中 ${shipments.length} 条进口记录，已建立海外代工采购链` });
  } else if (hasLocalTop50) {
    supplyScore = 20;
    factors.push({ dimension: 'SUPPLY_OPENNESS', points: 20, label: '本国洗衣凝珠 Top 10–50 非巨头挑战者品牌，轻资产高概率依赖外部 OEM/ODM 凝珠产线' });
  } else if (brand.icp_segment === 'B_DISTRIBUTOR') {
    supplyScore = 22;
    factors.push({ dimension: 'SUPPLY_OPENNESS', points: 22, label: '纯零售/渠道分销采购商，无自有生产厂，天然依赖外部 OEM 供货' });
  } else if (brand.icp_segment === 'A2_ADJACENT') {
    supplyScore = 19;
    factors.push({ dimension: 'SUPPLY_OPENNESS', points: 19, label: '非日化自建制造背景跨界品牌，新品 100% 依赖外部 ODM/OEM' });
  } else if (hasRetailChannelProof) {
    supplyScore = factoryAuditedClear ? 19 : 17;
    factors.push({
      dimension: 'SUPPLY_OPENNESS',
      points: supplyScore,
      label: factoryAuditedClear
        ? '商超/合规渠道品牌且通过官网无自建工厂核验，具备明确 OEM 代工合作条件'
        : '商超/合规渠道品牌，具备较高 OEM 代工外包潜力',
    });
  } else if (brand.storefront_platform === 'SHOPIFY' || brand.icp_segment === 'A1_NATIVE') {
    supplyScore = factoryAuditedClear ? 17 : 15;
    factors.push({
      dimension: 'SUPPLY_OPENNESS',
      points: supplyScore,
      label: factoryAuditedClear
        ? '轻资产消费品牌，官网核验无自有生产设施，倾向外部合同制造'
        : '轻资产独立站消费品牌，倾向外部合同制造',
    });
  } else {
    supplyScore = 12;
    factors.push({ dimension: 'SUPPLY_OPENNESS', points: 12, label: '独立家清消费品牌，具备外部 OEM 扩品潜力' });
  }

  // 3. Dimension 3: Timing & Pain Signal Sharpness (0-25)
  let timingScore = 0;
  const nowMs = Date.now();
  const dynamicSignals = signals.filter(
    (s) =>
      s.trust_tier !== 'INFERRED_HYPOTHESIS' &&
      s.severity_score >= 14 &&
      [
        'DISSOLUTION_FAILURE',
        'LEAKAGE',
        'CLUMPING',
        'PACKAGING_DAMAGE',
        'PERFORMANCE_ODOR',
        'STOCKOUT_DELAY',
        'TRADING_CO_IMPORTER',
        'OEM_IMPORTER',
        'CONTRACT_PO_BUYER',
        'EPA_COMMERCIAL_BUYER',
        'TRADEMARK_FILING',
        'CATEGORY_GAP',
        'CROWDFUNDING_LAUNCH',
        'FUNDING_EXPANSION',
        'AD_SCALING_MOMENTUM',
        'HIRING_SUPPLY_CHAIN',
        'TRADE_SHOW_BUYER',
        'AMAZON_NEW_RELEASE_SURGE',
        'COMPLIANCE_RECALL_WINDOW',
        'LOCAL_MARKET_TOP_50',
      ].includes(s.signal_type),
  );

  if (dynamicSignals.length > 0) {
    const distinctDynamicTypes = new Set(dynamicSignals.map((s) => s.signal_type));
    const topSig = dynamicSignals[0];
    const ageDays = topSig.observed_at ? Math.max(0, (nowMs - Date.parse(topSig.observed_at)) / 86_400_000) : 0;
    const recencyPenalty = Number.isFinite(ageDays) && ageDays > 180 ? 3 : 0;
    const multiTypeBonus = distinctDynamicTypes.size > 1 ? 3 : 0;
    timingScore = Math.max(12, Math.min(25, Math.max(17, topSig.severity_score) + multiTypeBonus - recencyPenalty));
    factors.push({ dimension: 'TIMING_SIGNAL', points: timingScore, label: topSig.headline });
  } else if (signals.length > 0) {
    timingScore = Math.min(12, Math.max(8, signals[0].severity_score - 5));
    factors.push({ dimension: 'TIMING_SIGNAL', points: timingScore, label: `静态渠道/扩品信号：${signals[0].headline}` });
  } else {
    timingScore = 5;
    factors.push({ dimension: 'TIMING_SIGNAL', points: 5, label: '仅静态在售，尚无明确差评痛点或扩品窗口信号' });
  }

  // 4. Dimension 4: Contact Reachability (0-20) — strictly ignore OTHER_IRRELEVANT / blocked / departed contacts
  let reachScore = 0;
  const BUYER_ROLES = new Set(['FOUNDER', 'OPS_SUPPLY_CHAIN', 'SOURCING', 'PRODUCT_DEV', 'BUYER']);
  const activeContacts = contacts.filter((c) => c.tenure_status !== 'LIKELY_DEPARTED');
  const deliverableExec = activeContacts.find(
    (c) => c.deliverability === 'DELIVERABLE' && BUYER_ROLES.has(c.seniority_role) && Boolean(c.email),
  );
  const mxOrCatchAllExec = activeContacts.find(
    (c) => ['MX_VALID', 'CATCH_ALL'].includes(c.deliverability) && BUYER_ROLES.has(c.seniority_role) && Boolean(c.email),
  );
  const wholesaleMail = activeContacts.find(
    (c) => c.seniority_role === 'WHOLESALE_CHANNEL' && ['DELIVERABLE', 'MX_VALID', 'CATCH_ALL'].includes(c.deliverability) && Boolean(c.email),
  );
  const linkedinExec = activeContacts.find(
    (c) => Boolean(c.linkedin_url) && BUYER_ROLES.has(c.seniority_role) && (c.confidence_score ?? 50) >= 50,
  );
  const storefrontMail = activeContacts.find(
    (c) => c.seniority_role === 'GENERIC_FALLBACK' && ['DELIVERABLE', 'MX_VALID', 'CATCH_ALL'].includes(c.deliverability) && Boolean(c.email),
  );

  if (deliverableExec) {
    reachScore = 20;
    factors.push({ dimension: 'REACHABILITY', points: 20, label: `已锁定实测可直达决策人邮箱 (${deliverableExec.email})` });
  } else if (mxOrCatchAllExec) {
    reachScore = 15;
    factors.push({ dimension: 'REACHABILITY', points: 15, label: `已锁定决策人企业邮箱 (${mxOrCatchAllExec.email} · ${mxOrCatchAllExec.deliverability})` });
  } else if (wholesaleMail) {
    reachScore = 12;
    factors.push({ dimension: 'REACHABILITY', points: 12, label: `已提取品牌商务/批发合作渠道 (${wholesaleMail.email})` });
  } else if (linkedinExec) {
    reachScore = 10;
    factors.push({ dimension: 'REACHABILITY', points: 10, label: `已定位在职决策人 LinkedIn (${linkedinExec.full_name} · ${linkedinExec.job_title || linkedinExec.seniority_role})` });
  } else if (storefrontMail) {
    reachScore = 5;
    factors.push({ dimension: 'REACHABILITY', points: 5, label: `仅有官网通用公开邮箱 (${storefrontMail.email})，建议补全实名决策人` });
  } else {
    reachScore = 0;
    factors.push({ dimension: 'REACHABILITY', points: 0, label: '暂缺可触达在职决策人或商务合作邮箱' });
  }

  let totalScore = Math.min(100, icpScore + supplyScore + timingScore + reachScore);

  // Category detection & Solution Card Matching (ignore non-target ADJACENT_HOME_CARE SKUs so liquid brands aren't falsely marked as native pod lines)
  const VALID_TARGET_CATS = new Set(['LAUNDRY_PODS', 'DISHWASHER_TABLETS', 'SCENT_BOOSTERS', 'LAUNDRY_SHEETS']);
  const detectedCats = new Set<string>(brand.product_categories.filter((c) => VALID_TARGET_CATS.has(c)));
  for (const s of skus) if (s.category && VALID_TARGET_CATS.has(s.category)) detectedCats.add(s.category);
  const recommendedCategories = detectedCats.size > 0
    ? [...detectedCats]
    : (brand.icp_segment === 'A2_ADJACENT' ? ['LAUNDRY_PODS', 'SCENT_BOOSTERS'] : ['LAUNDRY_PODS']);
  const primaryCategory = recommendedCategories[0] || 'LAUNDRY_PODS';

  const PRODUCT_PAIN_SIGNALS = new Set([
    'DISSOLUTION_FAILURE',
    'LEAKAGE',
    'CLUMPING',
    'PACKAGING_DAMAGE',
    'PERFORMANCE_ODOR',
    'COMPLIANCE_RECALL_WINDOW',
  ]);
  const signalSeverityByType = new Map<string, number>();
  for (const s of signals) {
    const prev = signalSeverityByType.get(s.signal_type) ?? 0;
    if (s.severity_score > prev) signalSeverityByType.set(s.signal_type, s.severity_score);
  }
  let bestCard = cards[0] || null;
  let bestCardScore = -1;
  for (const card of cards) {
    let affinity = 0;
    for (const st of card.target_signal_types) {
      const sev = signalSeverityByType.get(st);
      if (sev !== undefined) {
        affinity += (PRODUCT_PAIN_SIGNALS.has(st) ? 12 : 10) + sev / 100;
      }
    }
    if (card.target_icp_segments.includes(brand.icp_segment)) affinity += 4;
    if (card.target_categories.includes(primaryCategory)) affinity += 3;
    if (affinity > bestCardScore) {
      bestCardScore = affinity;
      bestCard = card;
    }
  }

  // Deduplicate whyNowParts by signal_type so repeated signals of the same type never crowd out diverse evidence
  const seenSigTypes = new Set<string>();
  const whyNowParts: string[] = [];
  for (const s of signals) {
    if (seenSigTypes.has(s.signal_type)) continue;
    seenSigTypes.add(s.signal_type);
    whyNowParts.push(s.headline);
    if (whyNowParts.length >= 2) break;
  }
  const whyNowSummary = whyNowParts.length
    ? whyNowParts.join('；')
    : (brand.icp_segment === 'A2_ADJACENT'
      ? `${brand.canonical_name} 属于高契合跨界扩品品牌，适合以 20,000 粒 ODM 现成配方切入。`
      : `${brand.canonical_name} 符合目标市场家清代工基础体量画像。`);

  const isBrandedReseller = Boolean(brand.metadata && brand.metadata.branded_goods_reseller === true);
  if (isBrandedReseller) {
    totalScore = Math.min(totalScore, 48);
    factors.push({ dimension: 'ICP_FIT', points: 0, label: '大牌成品分销商（Tide/Downy/Ariel 等批发），自动降权观察' });
  }

  let targetStatus = 'READY_FOR_BATTLE';
  const nonReachScore = icpScore + supplyScore + timingScore;
  const hasVerifiedEntityAnchor = Boolean(brand.normalized_domain || brand.amazon_store_url || shipments.length > 0);
  if (brand.icp_segment === 'BELOW_MOQ' || isBrandedReseller || inProhibitedMarket) {
    targetStatus = 'WATCHLIST';
  } else if (!hasVerifiedEntityAnchor && nonReachScore >= 46) {
    targetStatus = 'HIGH_FIT_NEEDS_CONTACT';
  } else if (reachScore < 10 && nonReachScore >= 46) {
    targetStatus = 'HIGH_FIT_NEEDS_CONTACT';
  } else if (reachScore >= 10 && reachScore < 15 && totalScore < 65 && nonReachScore >= 46) {
    targetStatus = 'HIGH_FIT_NEEDS_CONTACT';
  } else if (totalScore < 65 || reachScore < 10 || !hasVerifiedEntityAnchor) {
    targetStatus = 'WATCHLIST';
  }

  const primarySourceAttribution = brand.first_seen_source || signals[0]?.source_connector_type || brand.discovery_sources[0] || 'MANUAL';

  const result: OpportunityScoreResult = {
    totalScore,
    icpFitScore: icpScore,
    supplyOpennessScore: supplyScore,
    timingSignalScore: timingScore,
    reachabilityScore: reachScore,
    primaryCategory,
    recommendedCategories,
    matchedSolutionCardId: bestCard?.id || null,
    matchedSolutionCode: bestCard?.code || null,
    whyNowSummary,
    targetStatus,
    primarySourceAttribution,
    factors,
  };

  await upsertOpportunityRow(pool, workspaceId, brandId, result, '');
  return result;
}

async function upsertOpportunityRow(
  pool: Pick<pg.Pool, 'query'>,
  workspaceId: string,
  brandId: string,
  score: OpportunityScoreResult,
  disqualifyReason: string,
) {
  const existing = await pool.query<{ id: string; status: string }>(
    'SELECT id, status FROM opportunities WHERE workspace_id = $1 AND brand_id = $2',
    [workspaceId, brandId],
  );
  const curRow = existing.rows[0];
  const curStatus = curRow?.status;
  // Preserve engaged sales pipeline stages unless explicitly disqualified
  const nextStatus =
    score.targetStatus === 'DISQUALIFIED'
      ? 'DISQUALIFIED'
      : curStatus && ENGAGED_STATUSES.has(curStatus)
        ? curStatus
        : score.targetStatus;

  const breakdownJson = JSON.stringify({ factors: score.factors, matched_solution_code: score.matchedSolutionCode });

  if (curRow) {
    await pool.query(
      `UPDATE opportunities SET
        primary_category = $2,
        recommended_categories = $3,
        matched_solution_card_id = COALESCE($4, matched_solution_card_id),
        total_score = $5,
        icp_fit_score = $6,
        supply_openness_score = $7,
        timing_signal_score = $8,
        reachability_score = $9,
        score_breakdown = $10::jsonb,
        why_now_summary = $11,
        status = $12,
        disqualify_reason = CASE WHEN $13 <> '' THEN $13 ELSE disqualify_reason END,
        primary_source_attribution = COALESCE(NULLIF(primary_source_attribution,''), $14),
        updated_at = NOW()
      WHERE id = $1`,
      [
        curRow.id,
        score.primaryCategory,
        score.recommendedCategories,
        score.matchedSolutionCardId,
        score.totalScore,
        score.icpFitScore,
        score.supplyOpennessScore,
        score.timingSignalScore,
        score.reachabilityScore,
        breakdownJson,
        score.whyNowSummary,
        nextStatus,
        disqualifyReason,
        score.primarySourceAttribution,
      ],
    );
    return;
  }

  await pool.query(
    `INSERT INTO opportunities (
      workspace_id, brand_id, primary_category, recommended_categories,
      matched_solution_card_id, total_score, icp_fit_score, supply_openness_score,
      timing_signal_score, reachability_score, score_breakdown, why_now_summary,
      status, disqualify_reason, primary_source_attribution, updated_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14,$15,NOW())
    ON CONFLICT (workspace_id, brand_id) DO UPDATE SET
      primary_category = EXCLUDED.primary_category,
      recommended_categories = EXCLUDED.recommended_categories,
      matched_solution_card_id = COALESCE(EXCLUDED.matched_solution_card_id, opportunities.matched_solution_card_id),
      total_score = EXCLUDED.total_score,
      icp_fit_score = EXCLUDED.icp_fit_score,
      supply_openness_score = EXCLUDED.supply_openness_score,
      timing_signal_score = EXCLUDED.timing_signal_score,
      reachability_score = EXCLUDED.reachability_score,
      score_breakdown = EXCLUDED.score_breakdown,
      why_now_summary = EXCLUDED.why_now_summary,
      status = $13,
      disqualify_reason = CASE WHEN $14 <> '' THEN $14 ELSE opportunities.disqualify_reason END,
      primary_source_attribution = COALESCE(NULLIF(opportunities.primary_source_attribution,''), EXCLUDED.primary_source_attribution),
      updated_at = NOW()`,
    [
      workspaceId,
      brandId,
      score.primaryCategory,
      score.recommendedCategories,
      score.matchedSolutionCardId,
      score.totalScore,
      score.icpFitScore,
      score.supplyOpennessScore,
      score.timingSignalScore,
      score.reachabilityScore,
      breakdownJson,
      score.whyNowSummary,
      nextStatus,
      disqualifyReason,
      score.primarySourceAttribution,
    ],
  );
}
