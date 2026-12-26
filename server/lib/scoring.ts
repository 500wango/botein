import type pg from 'pg';
import { Semaphore, TtlLruCache } from './concurrency.ts';
import { normalizeCompanyName, type IcpSegment } from './entity-gate.ts';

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

interface ShipmentObservation {
  shipper_type: string;
  shipper_raw: string;
  teu_count: string | null;
  days_ago: number | null;
}

// Compare equal arrival windows, never the crawl dates. A new name in a sample is not a supplier switch.
function describeShipmentChange(rows: ShipmentObservation[]): string {
  const recent = rows.filter(r => r.days_ago !== null && r.days_ago >= 0 && r.days_ago < 90);
  const prior = rows.filter(r => r.days_ago !== null && r.days_ago >= 90 && r.days_ago < 180);
  const days = (group: ShipmentObservation[]) => new Set(group.map(r => r.days_ago)).size;
  if (days(prior) < 2 || days(recent) < 2) return '';
  const changes = [`前 90 天 → 近 90 天样本：${prior.length} → ${recent.length} 票`];
  if ([...prior, ...recent].every(r => r.teu_count !== null)) {
    const volume = (group: ShipmentObservation[]) => group.reduce((n, r) => n + Number(r.teu_count), 0).toFixed(1);
    changes.push(`${volume(prior)} → ${volume(recent)} TEU`);
  }
  const name = (r: ShipmentObservation) => normalizeCompanyName(r.shipper_raw).replace(/ /g, '');
  const known = new Set(prior.map(name).filter(Boolean));
  const seen = new Map<string, number>();
  for (const r of recent) {
    const key = name(r);
    if (r.days_ago === null || key.length < 4 || !['FACTORY', 'TRADING_CO'].includes(r.shipper_type) || known.has(key)) continue;
    if (known.size && seen.has(key) && seen.get(key) !== r.days_ago) {
      changes.push(`近 90 天样本新增发货方 ${r.shipper_raw}，合作关系待核实`);
      break;
    }
    seen.set(key, r.days_ago);
  }
  return changes.join('；');
}

export async function recalculateBrandOpportunity(
  pool: Pick<pg.Pool, 'query'>,
  workspaceId: string,
  brandId: string,
): Promise<OpportunityScoreResult | null> {
  // A merge runs on a single transaction client. Only the pool can run reads concurrently.
  const serial = 'release' in pool ? new Semaphore(1) : null;
  const read = <T extends pg.QueryResultRow>(sql: string, args: string[]) =>
    serial ? serial.run(() => pool.query<T>(sql, args)) : pool.query<T>(sql, args);
  const [brandRes, skusRes, sigRes, shipRes, contactRes, rankingsRes, cachedWsMeta] = await Promise.all([
    read<{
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
    read<{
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
       FROM dossier_skus WHERE workspace_id = $1 AND brand_id = $2 ORDER BY observed_at DESC`,
      [workspaceId, brandId],
    ),
    read<{
      id: string;
      signal_type: string;
      trust_tier: string;
      severity_score: number;
      headline: string;
      source_connector_type: string;
      observed_at: string;
    }>(
      `SELECT id, signal_type, trust_tier, severity_score, headline, source_connector_type, observed_at
       FROM dossier_signals WHERE workspace_id = $1 AND brand_id = $2 AND usable_for_outreach
       ORDER BY severity_score DESC, observed_at DESC`,
      [workspaceId, brandId],
    ),
    read<ShipmentObservation>(
      `SELECT shipper_type, shipper_raw, teu_count, CURRENT_DATE - arrival_date AS days_ago
       FROM reported_shipments WHERE workspace_id = $1 AND brand_id = $2
       ORDER BY arrival_date DESC NULLS LAST`,
      [workspaceId, brandId],
    ),
    read<{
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
       FROM eligible_contacts WHERE workspace_id = $1 AND brand_id = $2`,
      [workspaceId, brandId],
    ),
    read<{
      country_code: string;
      raw_rank: number;
      challenger_rank: number;
      sku_count: number;
      local_origin_status: string;
      channel_sources: string[];
    }>(
      `SELECT country_code, raw_rank, challenger_rank, sku_count, local_origin_status, channel_sources
       FROM brand_market_rankings WHERE workspace_id = $1 AND brand_id = $2
       AND observed_at >= NOW() - INTERVAL '60 days' AND local_origin_status <> 'CROSS_BORDER_WHITE_LABEL'
       ORDER BY raw_rank ASC`,
      [workspaceId, brandId],
    ),
    (async () => {
      const hit = wsScoringMetaCache.get(workspaceId);
      if (hit) return hit;
      const [wsRes, fpRes, cardsRes] = await Promise.all([
        read<{ supported_markets: string[] }>('SELECT supported_markets FROM workspaces WHERE id = $1', [workspaceId]),
        read<{ prohibited_markets: string[] }>('SELECT prohibited_markets FROM factory_profiles WHERE workspace_id = $1', [workspaceId]).catch(() => ({ rows: [] as Array<{ prohibited_markets: string[] }> })),
        read<{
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
  const totalTeu = shipments.reduce((acc, s) => acc + Number(s.teu_count ?? 0), 0);
  const topRanking = rankings[0] || null;

  if (topRanking && topRanking.raw_rank <= 50) {
    const pts = topRanking.local_origin_status === 'VERIFIED_LOCAL' ? 28 : 26;
    icpScore += pts;
    factors.push({
      dimension: 'ICP_FIT',
      points: pts,
      label: `${topRanking.country_code} 洗衣凝珠样本综合排名 #${topRanking.raw_rank}（${topRanking.sku_count} 个 SKU，非销量排名）`,
    });
  } else if (estUnits >= 1000 && estUnits <= 500000) {
    const pts = estUnits > 60000 ? 29 : 28;
    icpScore += pts;
    factors.push({ dimension: 'ICP_FIT', points: pts, label: `月销体量估算 ~${estUnits.toLocaleString()} 件，契合 2万–50万粒起订区间` });
  } else if (totalTeu >= 2) {
    icpScore += 27;
    factors.push({ dimension: 'ICP_FIT', points: 27, label: `提单已知柜量合计 ${totalTeu.toFixed(1)} TEU` });
  } else if (hasContractPo) {
    icpScore += 26;
    factors.push({ dimension: 'ICP_FIT', points: 26, label: 'USAspending 实锤洗涤剂/凝珠招采中标主体，具备持续大宗履约需求' });
  } else if (brand.icp_segment === 'B_DISTRIBUTOR') {
    icpScore += 25;
    factors.push({ dimension: 'ICP_FIT', points: 25, label: 'B2B 商业分销 / 餐饮酒店供应 / 连锁渠道买方，天然集采体量' });
  } else if (brand.icp_segment === 'A2_ADJACENT' && skus.length >= 3) {
    icpScore += 22;
    factors.push({ dimension: 'ICP_FIT', points: 22, label: `成熟跨界香氛/家居品牌 (${skus.length} 个产品记录)，匹配 2万粒 ODM 快反扩品` });
  } else if (hasEpaOrRetail && skus.length > 0) {
    icpScore += 24;
    factors.push({ dimension: 'ICP_FIT', points: 24, label: '零售渠道或 EPA 家用产品名录有对应产品，销量待核实' });
  } else if (hasEpaOrRetail) {
    icpScore += 19;
    factors.push({ dimension: 'ICP_FIT', points: 19, label: '零售渠道或 EPA 产品名录有记录，待补全 SKU' });
  } else if (brand.storefront_platform === 'SHOPIFY' && skus.length >= 2) {
    icpScore += 22;
    factors.push({ dimension: 'ICP_FIT', points: 22, label: `活跃独立站 D2C 品牌 (${skus.length} 个目标品类 SKU 在架)` });
  } else if (hasTrademark) {
    icpScore += 20;
    factors.push({ dimension: 'ICP_FIT', points: 20, label: 'USPTO Class 003 真实商标主体，筹备新品阶段' });
  } else if ((brand.estimated_monthly_traffic || 0) >= 10000 || skus.length >= 1) {
    icpScore += 17;
    factors.push({ dimension: 'ICP_FIT', points: 17, label: '具备公开产品记录或独立站基础流量' });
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
  const hasTradingImporter = shipments.some(s => s.shipper_type === 'TRADING_CO');
  const supplyScore = hasTradingImporter ? 25 : shipments.some(s => s.shipper_type === 'FACTORY') ? 18 : shipments.length ? 10 : 0;
  const supplyLabel = hasTradingImporter
    ? '进口提单发货方疑似贸易商，直供意向待核实'
    : shipments.length ? `命中 ${shipments.length} 条进口记录，代工关系待核实` : '缺少外部供货证据，生产模式待核实';
  factors.push({ dimension: 'SUPPLY_OPENNESS', points: supplyScore, label: [supplyLabel, describeShipmentChange(shipments)].filter(Boolean).join('；') });

  // 3. Dimension 3: Timing & Pain Signal Sharpness (0-25)
  let timingScore = 0;
  const nowMs = Date.now();
  const dynamicSignals = signals.filter(
    (s) =>
      Date.parse(s.observed_at) >= nowMs - 180 * 86_400_000 &&
      s.severity_score >= 14 &&
      [
        'SOURCING_REQUEST',
        'DISSOLUTION_FAILURE',
        'LEAKAGE',
        'CLUMPING',
        'PACKAGING_DAMAGE',
        'PERFORMANCE_ODOR',
        'STOCKOUT_DELAY',
        'CONTRACT_PO_BUYER',
        'TRADEMARK_FILING',
        'CROWDFUNDING_LAUNCH',
        'FUNDING_EXPANSION',
        'AD_SCALING_MOMENTUM',
        'HIRING_SUPPLY_CHAIN',
        'TRADE_SHOW_BUYER',
        'AMAZON_NEW_RELEASE_SURGE',
        'COMPLIANCE_RECALL_WINDOW',
      ].includes(s.signal_type),
  );

  if (dynamicSignals.length > 0) {
    const topSig = dynamicSignals[0];
    const otherSource = dynamicSignals.some(s => s.source_connector_type !== topSig.source_connector_type && s.signal_type !== topSig.signal_type);
    timingScore = Math.min(25, topSig.severity_score + (otherSource ? 3 : 0));
    factors.push({ dimension: 'TIMING_SIGNAL', points: timingScore, label: topSig.headline });
  } else {
    factors.push({ dimension: 'TIMING_SIGNAL', points: 0, label: '暂无近期采购时机或产品痛点证据' });
  }

  // 4. Dimension 4: Contact Reachability (0-20) — strictly ignore OTHER_IRRELEVANT / blocked / departed contacts
  let reachScore = 0;
  const BUYER_ROLES = new Set(['FOUNDER', 'OPS_SUPPLY_CHAIN', 'SOURCING', 'PRODUCT_DEV', 'BUYER']);
  const executives = contacts.filter(c => BUYER_ROLES.has(c.seniority_role));
  const activeContacts = executives.filter(c => c.tenure_status === 'ACTIVE_CONFIRMED');
  const deliverableExec = activeContacts.find(
    (c) => c.deliverability === 'DELIVERABLE' && Boolean(c.email),
  );
  const mxOrCatchAllExec = activeContacts.find(
    (c) => ['MX_VALID', 'CATCH_ALL'].includes(c.deliverability) && Boolean(c.email),
  );
  const wholesaleMail = contacts.find(
    (c) => c.seniority_role === 'WHOLESALE_CHANNEL' && ['DELIVERABLE', 'MX_VALID', 'CATCH_ALL'].includes(c.deliverability) && Boolean(c.email),
  );
  const linkedinExec = activeContacts.find(
    (c) => Boolean(c.linkedin_url) && (c.confidence_score ?? 50) >= 50,
  );
  const storefrontMail = contacts.find(
    (c) => c.seniority_role === 'GENERIC_FALLBACK' && ['DELIVERABLE', 'MX_VALID', 'CATCH_ALL'].includes(c.deliverability) && Boolean(c.email),
  );

  const pendingExec = executives.find(c => c.tenure_status !== 'ACTIVE_CONFIRMED' && c.email && c.deliverability === 'DELIVERABLE');
  const pendingLinkedin = executives.find(c => c.tenure_status !== 'ACTIVE_CONFIRMED' && c.linkedin_url && c.confidence_score >= 50);

  if (deliverableExec) {
    reachScore = 20;
    factors.push({ dimension: 'REACHABILITY', points: 20, label: `已锁定实测可直达决策人邮箱 (${deliverableExec.email})` });
  } else if (mxOrCatchAllExec) {
    reachScore = 15;
    factors.push({ dimension: 'REACHABILITY', points: 15, label: `已确认在职，个人邮箱可达性待核实 (${mxOrCatchAllExec.email} · ${mxOrCatchAllExec.deliverability})` });
  } else if (wholesaleMail) {
    reachScore = 12;
    factors.push({ dimension: 'REACHABILITY', points: 12, label: `已提取品牌商务/批发合作渠道 (${wholesaleMail.email})` });
  } else if (linkedinExec) {
    reachScore = 10;
    factors.push({ dimension: 'REACHABILITY', points: 10, label: `已定位在职决策人 LinkedIn (${linkedinExec.full_name} · ${linkedinExec.job_title || linkedinExec.seniority_role})` });
  } else if (pendingExec) {
    reachScore = 8;
    factors.push({ dimension: 'REACHABILITY', points: 8, label: `邮箱可达，任职待确认 (${pendingExec.email})` });
  } else if (storefrontMail) {
    reachScore = 5;
    factors.push({ dimension: 'REACHABILITY', points: 5, label: `仅有官网通用公开邮箱 (${storefrontMail.email})，建议补全实名决策人` });
  } else if (pendingLinkedin) {
    reachScore = 3;
    factors.push({ dimension: 'REACHABILITY', points: 3, label: `LinkedIn 任职待确认 (${pendingLinkedin.full_name})` });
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
  for (const s of dynamicSignals) {
    if (seenSigTypes.has(s.signal_type)) continue;
    seenSigTypes.add(s.signal_type);
    whyNowParts.push(s.headline);
    if (whyNowParts.length >= 2) break;
  }
  const whyNowSummary = whyNowParts.length
    ? whyNowParts.join('；')
    : `${brand.canonical_name} 暂无明确的近期采购时机，需进一步核实。`;

  const isBrandedReseller = Boolean(brand.metadata && brand.metadata.branded_goods_reseller === true);
  if (isBrandedReseller) {
    totalScore = Math.min(totalScore, 48);
    factors.push({ dimension: 'ICP_FIT', points: 0, label: '大牌成品分销商（Tide/Downy/Ariel 等批发），自动降权观察' });
  }

  let targetStatus = 'READY_FOR_BATTLE';
  const nonReachScore = icpScore + supplyScore + timingScore;
  const hasVerifiedEntityAnchor = Boolean(
    (brand.normalized_domain && (brand.metadata?.website_verified === true || brand.metadata?.domain_locked === true)) ||
    (brand.amazon_store_url && skus.some(s => s.channel === 'AMAZON')) ||
    shipments.length || hasContractPo,
  );
  if (!hasVerifiedEntityAnchor || brand.icp_segment === 'BELOW_MOQ' || isBrandedReseller || inProhibitedMarket) {
    targetStatus = 'WATCHLIST';
  } else if (reachScore < 10 && nonReachScore >= 46) {
    targetStatus = 'HIGH_FIT_NEEDS_CONTACT';
  } else if (reachScore >= 10 && reachScore < 15 && totalScore < 65 && nonReachScore >= 46) {
    targetStatus = 'HIGH_FIT_NEEDS_CONTACT';
  } else if (totalScore < 65 || reachScore < 10) {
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

  result.targetStatus = await upsertOpportunityRow(pool, workspaceId, brandId, result, '');
  return result;
}

async function upsertOpportunityRow(
  pool: Pick<pg.Pool, 'query'>,
  workspaceId: string,
  brandId: string,
  score: OpportunityScoreResult,
  disqualifyReason: string,
) {
  // Decide against the current row under the conflict lock, not a stale pre-update snapshot.
  const saved = await pool.query<{ status: string }>(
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
      status = CASE
        WHEN EXCLUDED.status = 'DISQUALIFIED' THEN EXCLUDED.status
        WHEN opportunities.status IN ('DISQUALIFIED','SENT','FOLLOW_UP_DUE','REPLIED','MEETING','SAMPLE','QUOTATION','WON','LOST')
          THEN opportunities.status
        ELSE EXCLUDED.status END,
      disqualify_reason = CASE WHEN $14 <> '' THEN $14 ELSE opportunities.disqualify_reason END,
      primary_source_attribution = COALESCE(NULLIF(opportunities.primary_source_attribution,''), EXCLUDED.primary_source_attribution),
      updated_at = NOW()
    RETURNING status`,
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
      JSON.stringify({ factors: score.factors, matched_solution_code: score.matchedSolutionCode }),
      score.whyNowSummary,
      score.targetStatus,
      disqualifyReason,
      score.primarySourceAttribution,
    ],
  );
  return saved.rows[0].status;
}
