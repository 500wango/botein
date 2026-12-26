import type pg from 'pg';
import {
  runCleaningNewsFundingSync,
  runEwgCleaningSync,
  runFaireCrowdfundSync,
} from '../connectors/emerging-sources.ts';
import {
  enrichBrandMetaAdLibrary,
  runCpscRecallMonitorSync,
  runHiringIntentRadar,
  runMetaAdLibraryRadar,
  runTradeShowAndNewReleasesSync,
} from '../connectors/high-intent-sources.ts';
import {
  runGlobalCountryPodRankings,
  type GlobalCountryPodSyncOptions,
} from '../connectors/country-pod-rankings.ts';
import { runEpaRegistrySync } from '../connectors/epa-usda.ts';
import { runGovContractBuyersSync } from '../connectors/gov-contract-buyers.ts';
import { enrichBrandPublicReviewPain, probeStorefrontDomain, runShopifyDiscoveryRadar } from '../connectors/shopify-probe.ts';
import { runSpecialtyRetailSync } from '../connectors/specialty-retail.ts';
import { runUsptoTrademarkSync } from '../connectors/uspto-trademark.ts';
import { probePublicCustomsIndex, runCustomsPublicRadar } from '../connectors/customs-bol.ts';
import { enrichBrandAmazonReviews, runDataForSeoAmazonRadar } from '../connectors/dataforseo.ts';
import {
  isCustomerSupportEmail,
  runPeopleWaterfallForBrand,
  syncSearchRuntimeFromWorkspace,
  verifyEmailDeliverability,
} from '../connectors/people-waterfall.ts';
import { discoverExternalPrSocialContacts, lookupSecFormDForBrand } from '../connectors/sec-edgar.ts';
import { isBrowserFetchEnabled } from '../lib/browser-fetch.ts';
import { mapWithConcurrency } from '../lib/concurrency.ts';
import type { DiscoveryBatch } from '../lib/discovery.ts';
import { cleanDisplayBrandName, normalizeDomain, upsertBrandEntity, upsertSignal } from '../lib/entity-gate.ts';
import {
  auditBrandWebsiteAndFactory,
  resolveEntityWebsiteAndLinkedin,
  type BrandWebsiteAndFactoryAuditResult,
} from '../lib/entity-resolver.ts';
import { generateOpportunityPitch } from '../lib/pitch.ts';
import { recalculateBrandOpportunity } from '../lib/scoring.ts';
import { runWithSearchRuntime } from '../lib/ssrf.ts';

export async function recomputeConnectorAttributionStats(pool: pg.Pool, workspaceId: string): Promise<void> {
  const connectors = await pool.query<{ id: string; connector_type: string }>(
    'SELECT id, connector_type FROM source_connectors WHERE workspace_id = $1',
    [workspaceId],
  );

  await mapWithConcurrency(connectors.rows, 6, async (conn) => {
    const type = conn.connector_type;
    const providerHint =
      type === 'APOLLO_PEOPLE_WATERFALL'
        ? '%APOLLO%'
        : type === 'ICYPEAS_EMAIL_FINDER'
          ? '%ICYPEAS%'
          : type === 'FULLENRICH_WATERFALL'
            ? '%FULLENRICH%'
            : type === 'PROSPEO_EMAIL_FINDER'
              ? '%PROSPEO%'
              : type === 'HUNTER_DOMAIN_FINDER'
                ? '%HUNTER%'
                : type === 'SEC_EDGAR_FORM_D'
                  ? '%SEC_EDGAR%'
                  : type === 'BOUNCEBAN_CATCHALL_VERIFIER'
                      ? '%PERMUTATOR_BB%'
                      : type === 'MILLIONVERIFIER_VALIDATOR'
                        ? '%PERMUTATOR%'
                        : '__NONE__';
    const agg = (
      await pool.query<{
        discovered_brands: string;
        assisted_brands: string;
        qualified_opps: string;
        emails_sent: string;
        positive_replies: string;
        bounces: string;
      }>(
        `WITH matched_brands AS (
          SELECT b.id, o.id AS opp_id, o.status, o.total_score,
            COALESCE(NULLIF(o.primary_source_attribution,''), NULLIF(b.first_seen_source,''), b.discovery_sources[1], '') = $2 AS first_touch,
            ($2 = ANY(b.discovery_sources)
              OR EXISTS (SELECT 1 FROM commercial_signals s WHERE s.brand_id = b.id AND s.source_connector_type = $2)
              OR ($3 <> '__NONE__' AND EXISTS (SELECT 1 FROM contacts c WHERE c.brand_id = b.id AND c.source_provider LIKE $3))) AS assisted
          FROM brands b LEFT JOIN opportunities o ON o.brand_id = b.id AND o.workspace_id = b.workspace_id
          WHERE b.workspace_id = $1 AND b.icp_segment NOT IN ('EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'REJECTED')
        ),
        matched_opps AS (
          SELECT opp_id AS id, total_score, status FROM matched_brands WHERE first_touch AND opp_id IS NOT NULL
        ),
        matched_msgs AS (
          SELECT m.status, m.reply_sentiment
          FROM outreach_messages m
          JOIN matched_opps mo ON mo.id = m.opportunity_id
          WHERE m.workspace_id = $1 AND m.channel = 'EMAIL' AND m.sent_at IS NOT NULL
        )
        SELECT
          (SELECT count(*) FROM matched_brands WHERE first_touch)::text AS discovered_brands,
          (SELECT count(*) FROM matched_brands WHERE NOT first_touch AND assisted)::text AS assisted_brands,
          (SELECT count(*) FROM matched_opps WHERE status IN ('READY_FOR_BATTLE','HIGH_FIT_NEEDS_CONTACT')
            OR (status NOT IN ('DISQUALIFIED','WATCHLIST') AND total_score >= 60))::text AS qualified_opps,
          (SELECT count(*) FROM matched_msgs WHERE status IN ('SENT', 'REPLIED', 'BOUNCED'))::text AS emails_sent,
          (SELECT count(*) FROM matched_msgs WHERE status = 'REPLIED' AND reply_sentiment = 'POSITIVE')::text AS positive_replies,
          (SELECT count(*) FROM matched_msgs WHERE status = 'BOUNCED')::text AS bounces`,
        [workspaceId, type, providerHint],
      )
    ).rows[0];

    const nextStats = {
      discovered_brands: Number(agg.discovered_brands || 0),
      qualified_opps: Number(agg.qualified_opps || 0),
      emails_sent: Number(agg.emails_sent || 0),
      positive_replies: Number(agg.positive_replies || 0),
      bounces: Number(agg.bounces || 0),
      assisted_brands: Number(agg.assisted_brands),
    };

    await pool.query(
      'UPDATE source_connectors SET stats = stats || $2::jsonb, updated_at = NOW() WHERE id = $1',
      [conn.id, JSON.stringify(nextStats)],
    );
  });
}

const AUDIT_FRESHNESS_MS = 7 * 86_400_000;

/**
 * Mandatory dual gate persisted on every discovered opportunity:
 * 1) Verifies official website correctness (clears wrong/dead/off-industry domains or upgrades to verified site);
 * 2) Audits homepage, About/FAQ/Manufacturing subpages & public search for own-factory / giant ownership.
 */
export async function auditAndPersistBrandWebsiteAndFactory(
  pool: pg.Pool,
  workspaceId: string,
  brand: {
    id: string;
    canonical_name: string;
    normalized_domain: string | null;
    icp_segment: string;
    hq_country: string;
    metadata?: Record<string, unknown> | null;
  },
  options: { forceAudit?: boolean; allowSearchFallback?: boolean } = {},
): Promise<BrandWebsiteAndFactoryAuditResult | null> {
  if (['EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'REJECTED'].includes(brand.icp_segment)) {
    return null;
  }

  const meta = brand.metadata || {};
  const lastAuditedRaw = typeof meta.factory_audited_at === 'string' ? Date.parse(meta.factory_audited_at) : NaN;
  const alreadyFresh =
    !options.forceAudit &&
    Number.isFinite(lastAuditedRaw) &&
    Date.now() - lastAuditedRaw < AUDIT_FRESHNESS_MS &&
    typeof meta.website_verified === 'boolean' &&
    typeof meta.factory_audit_status === 'string';
  if (alreadyFresh) return null;

  const marketCountry = typeof meta.market_country === 'string' && meta.market_country ? meta.market_country : brand.hq_country;
  const domainLocked = Boolean(meta.domain_locked);
  let hasVerifiedStorefrontSkus = false;
  if (brand.normalized_domain) {
    const skuDom = await pool.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM brand_skus
       WHERE workspace_id = $1 AND brand_id = $2
         AND channel IN ('SHOPIFY', 'WOOCOMMERCE')
         AND LOWER(product_url) LIKE $3`,
      [workspaceId, brand.id, `%${brand.normalized_domain.toLowerCase()}%`],
    );
    hasVerifiedStorefrontSkus = Number(skuDom.rows[0]?.n || 0) > 0;
  }

  const audit = await auditBrandWebsiteAndFactory({
    brandName: brand.canonical_name,
    currentDomain: brand.normalized_domain,
    countryCode: marketCountry,
    allowDistributorContext: brand.icp_segment === 'B_DISTRIBUTOR',
    allowSearchFallback: options.allowSearchFallback !== false,
    hasVerifiedStorefrontSkus,
    domainLocked,
  });

  // Ensure a newly resolved verified domain doesn't collide with another brand row in this workspace
  if (audit.domain) {
    const conflict = await pool.query<{ id: string }>(
      'SELECT id FROM brands WHERE workspace_id = $1 AND normalized_domain = $2 AND id <> $3 LIMIT 1',
      [workspaceId, audit.domain, brand.id],
    );
    if (conflict.rows.length > 0) {
      audit.domain = '';
      audit.website = '';
      audit.linkedinUrl = '';
      audit.websiteVerified = false;
      audit.websiteChanged = Boolean(brand.normalized_domain);
      audit.websiteReason = 'DOMAIN_CONFLICT';
    }
  }

  const auditMetadata: Record<string, unknown> = {
    website_verified: audit.websiteVerified,
    sourcing_request_url: audit.websiteVerified ? audit.sourcingRequest?.sourceUrl ?? null : null,
    website_verification_reason: audit.websiteReason,
    factory_audit_status: audit.factoryStatus,
    factory_audit_method: audit.factoryAuditMethod,
    factory_audit_evidence: audit.factoryEvidence,
    factory_audited_at: new Date().toISOString(),
  };

  if (audit.factoryStatus === 'SELF_MANUFACTURER' || audit.factoryStatus === 'EXCLUDED_GIANT') {
    auditMetadata.exclusion_reason = audit.factoryEvidence;
    await pool.query(
      `UPDATE brands SET
         icp_segment = $2,
         parent_company = CASE WHEN $3 <> '' THEN $3 ELSE parent_company END,
         exclusion_reason = $4,
         normalized_domain = $5,
         website = $6,
         metadata = COALESCE(metadata, '{}'::jsonb) || $7::jsonb,
         updated_at = NOW()
       WHERE id = $1`,
      [
        brand.id,
        audit.factoryStatus,
        audit.giantParent || '',
        audit.factoryEvidence,
        audit.domain || null,
        audit.website,
        JSON.stringify(auditMetadata),
      ],
    );
    await recalculateBrandOpportunity(pool, workspaceId, brand.id);
    return audit;
  }

  await pool.query(
    `UPDATE brands SET
       normalized_domain = $2,
       website = $3,
       linkedin_url = CASE WHEN linkedin_url = '' AND $4 <> '' THEN $4 ELSE linkedin_url END,
       metadata = COALESCE(metadata, '{}'::jsonb) || $5::jsonb,
       updated_at = NOW()
     WHERE id = $1`,
    [brand.id, audit.domain || null, audit.website, audit.linkedinUrl || '', JSON.stringify(auditMetadata)],
  );

  if (audit.websiteVerified && audit.sourcingRequest) {
    await upsertSignal(pool, workspaceId, brand.id, audit.sourcingRequest);
  }
  return audit;
}

export async function finalizeBrandsPipeline(
  pool: pg.Pool,
  workspaceId: string,
  brandIds: string[],
  options: {
    createdIds?: string[];
    enrichContacts?: boolean;
    enrichCustoms?: boolean;
    enrichAmazon?: boolean;
    enrichPublicPain?: boolean;
    forceAudit?: boolean;
  } = {},
) {
  const { runtimeConfig } = await syncSearchRuntimeFromWorkspace(pool, workspaceId);
  return runWithSearchRuntime(runtimeConfig, async () => {
    const uniqueIds = [...new Set(brandIds)];
    const created = new Set(options.createdIds);
    let added = 0;
    let updated = 0;
    let qualified = 0;
    let readyForBattle = 0;

    await mapWithConcurrency(uniqueIds, 4, async (brandId) => {
      const bRes = await pool.query<{
        id: string;
        canonical_name: string;
        normalized_domain: string | null;
        aliases: string[];
        status: string | null;
        icp_segment: string;
        hq_country: string;
        estimated_headcount: number | null;
        metadata: Record<string, unknown> | null;
      }>(
        `SELECT b.id, b.canonical_name, b.normalized_domain, b.aliases, b.icp_segment, b.hq_country,
                b.estimated_headcount, b.metadata, o.status
         FROM brands b LEFT JOIN opportunities o ON o.workspace_id = b.workspace_id AND o.brand_id = b.id
         WHERE b.id = $1 AND b.workspace_id = $2`,
        [brandId, workspaceId],
      );
      const brand = bRes.rows[0];
      if (!brand || brand.status === 'DISQUALIFIED') return;
      if (brand.status === 'WON' || brand.status === 'LOST') {
        updated++;
        return;
      }

      if (brand.icp_segment === 'EXCLUDED_GIANT' || brand.icp_segment === 'SELF_MANUFACTURER' || brand.icp_segment === 'REJECTED') {
        await recalculateBrandOpportunity(pool, workspaceId, brand.id);
        return;
      }

      // Mandatory dual verification gate: official website authenticity + own-factory / giant ownership audit
      const audit = await auditAndPersistBrandWebsiteAndFactory(pool, workspaceId, brand, {
        forceAudit: options.forceAudit,
      });
      if (audit) {
        brand.normalized_domain = audit.domain || null;
        if (audit.factoryStatus === 'SELF_MANUFACTURER' || audit.factoryStatus === 'EXCLUDED_GIANT') {
          return;
        }
      }

      const isNew = created.has(brandId);
      const verifiedDomain = brand.normalized_domain && (audit?.websiteVerified ?? brand.metadata?.website_verified === true);
      // Re-score existing evidence without replacing drafts. Unverified sites cannot drive paid lookups.
      const enrich = (isNew || !brand.status || options.forceAudit) && verifiedDomain && brand.icp_segment !== 'BELOW_MOQ';
      if (enrich) {
        const displayBrand = cleanDisplayBrandName(brand.canonical_name, brand.normalized_domain);

        // Run independent per-brand enrichments in parallel
        await Promise.all([
          options.enrichCustoms
            ? probePublicCustomsIndex(pool, workspaceId, brand.id, brand.canonical_name, brand.aliases).catch(() => 0)
            : Promise.resolve(0),
          options.enrichAmazon
            ? enrichBrandAmazonReviews(pool, workspaceId, brand.id, displayBrand, undefined, brand.hq_country || 'US').catch(() => null)
            : Promise.resolve(null),
          options.enrichPublicPain !== false && brand.icp_segment === 'A1_NATIVE'
            ? enrichBrandPublicReviewPain(pool, workspaceId, brand.id, displayBrand).catch(() => 0)
            : Promise.resolve(0),
        ]);

        // Recalculate initial ICP + supply + timing score first so paid contact waterfall & deep browser customs render only fire on worthy leads
        const preScore = await recalculateBrandOpportunity(pool, workspaceId, brand.id);
        if (!preScore || preScore.targetStatus === 'DISQUALIFIED') return;
        await Promise.all([
          options.enrichCustoms && preScore.totalScore >= 60 && isBrowserFetchEnabled()
            ? probePublicCustomsIndex(pool, workspaceId, brand.id, brand.canonical_name, brand.aliases, {
                deepRender: true,
              }).catch(() => 0)
            : Promise.resolve(0),
          options.enrichContacts !== false && preScore.totalScore >= 35
            ? runPeopleWaterfallForBrand(pool, workspaceId, {
                id: brand.id,
                canonicalName: brand.canonical_name,
                domain: brand.normalized_domain,
                estimatedHeadcount: brand.estimated_headcount,
                icpSegment: brand.icp_segment,
              }).catch(() => null)
            : Promise.resolve(null),
        ]);
      }

      const finalScore = await recalculateBrandOpportunity(pool, workspaceId, brand.id);
      if (!finalScore || finalScore.targetStatus === 'DISQUALIFIED') return;
      if (isNew) added++;
      else updated++;
      if (finalScore.targetStatus === 'READY_FOR_BATTLE' || finalScore.targetStatus === 'HIGH_FIT_NEEDS_CONTACT') {
        if (isNew) qualified++;
        if (isNew && finalScore.targetStatus === 'READY_FOR_BATTLE') readyForBattle++;
        if (!enrich) return;
        const oppRow = (
          await pool.query<{ id: string }>('SELECT id FROM opportunities WHERE workspace_id = $1 AND brand_id = $2', [
            workspaceId,
            brand.id,
          ])
        ).rows[0];
        if (oppRow) {
          await generateOpportunityPitch(pool, workspaceId, oppRow.id).catch(() => null);
        }
      }
    });

    await recomputeConnectorAttributionStats(pool, workspaceId);
    return {
      processed: uniqueIds.length, readyForBattle, new_brands: added, new_qualified: qualified,
      updated_brands: updated, excluded: uniqueIds.length - added - updated,
    };
  });
}

export async function deepDiveTarget(
  pool: pg.Pool,
  workspaceId: string,
  rawTarget: string,
): Promise<{
  opportunityId: string | null;
  brandId: string;
  brandName: string;
  icpSegment: string;
  excludedGiant: boolean;
  totalScore: number;
  status: string;
  steps: string[];
}> {
  const input = rawTarget.trim();
  if (!input) throw new Error('请输入品牌官网、Amazon 商品链接或品牌名称');

  const { runtimeConfig } = await syncSearchRuntimeFromWorkspace(pool, workspaceId);
  return runWithSearchRuntime(runtimeConfig, async () => {
    const steps: string[] = [];
    const asinMatch = input.match(/amazon\.com\/(?:[^/]+\/)?(?:dp|gp\/product)\/([A-Z0-9]{10})/i);
    const isUrlLike = /^https?:\/\//i.test(input) || /^[a-z0-9-]+\.[a-z]{2,}(?:\/.*)?$/i.test(input);

    let domain = '';
    let brandName = '';
    let asin = asinMatch?.[1] || '';

    if (asin) {
      steps.push(`识别到 Amazon ASIN: ${asin}`);
      const slug = input.match(/amazon\.com\/([^/]+)\/dp\//i)?.[1]?.replace(/-/g, ' ') || '';
      brandName = slug.split(' ').slice(0, 3).join(' ').trim() || `Amazon Brand ${asin}`;
      const resolved = await resolveEntityWebsiteAndLinkedin(brandName, 'laundry cleaning brand');
      domain = resolved.websiteVerified ? resolved.domain : '';
      if (domain) steps.push(`已实测核验官方独立站域名: ${domain}`);
    } else if (isUrlLike) {
      domain = normalizeDomain(input);
      steps.push(`解析目标独立站域名: ${domain}`);
    } else {
      brandName = input;
      const resolved = await resolveEntityWebsiteAndLinkedin(brandName, 'laundry cleaning official website');
      domain = resolved.websiteVerified ? resolved.domain : '';
      steps.push(
        domain
          ? `已实测核验官方独立站域名: ${domain}`
          : `未核验到匹配的独立站官网（已留空防误配），将按品牌实体「${brandName}」深度核查`,
      );
    }

    let brandId = '';
    let resolvedName = brandName || domain;
    let icpSegment = 'A1_NATIVE';
    let excludedGiant = false;

    if (domain) {
      const probed = await probeStorefrontDomain(pool, workspaceId, domain, {
        discoverySource: 'INSTANT_DEEP_DIVE',
        hintBrandName: brandName || undefined,
      });
      if (probed) {
        brandId = probed.brandId;
        resolvedName = probed.brandName;
        icpSegment = probed.icpSegment;
        excludedGiant = probed.excludedGiant;
        steps.push(
          excludedGiant
            ? `ICP 门禁拦截: ${resolvedName} (${icpSegment === 'SELF_MANUFACTURER' ? '品牌自有工厂/同业制造厂' : '跨国日化巨头'})`
            : `货架结构化探测完成 (${probed.skusUpserted} 个目标 SKU，${probed.signalsUpserted} 条商机信号${probed.usedBrowserFallback ? ' · 已触发 CloakBrowser 渲染兜底' : ''})`,
        );
      }
    }

    if (!brandId) {
      const entity = await upsertBrandEntity(pool, workspaceId, {
        canonicalName: resolvedName,
        domain,
        website: domain ? `https://${domain}` : '',
        icpSegment: 'A1_NATIVE',
        discoverySource: 'INSTANT_DEEP_DIVE',
      });
      brandId = entity.id;
      resolvedName = entity.canonicalName;
      icpSegment = entity.icpSegment;
      excludedGiant = entity.icpSegment === 'EXCLUDED_GIANT' || entity.icpSegment === 'SELF_MANUFACTURER';
    }

    if (!excludedGiant) {
      // Mandatory dual verification gate in 60s Instant Deep Dive: verify official website & own-factory status
      const bAuditRow = (
        await pool.query<{
          id: string;
          canonical_name: string;
          normalized_domain: string | null;
          icp_segment: string;
          hq_country: string;
          metadata: Record<string, unknown> | null;
        }>(
          'SELECT id, canonical_name, normalized_domain, icp_segment, hq_country, metadata FROM brands WHERE id = $1 AND workspace_id = $2',
          [brandId, workspaceId],
        )
      ).rows[0];
      if (bAuditRow) {
        const audit = await auditAndPersistBrandWebsiteAndFactory(pool, workspaceId, bAuditRow, {
          forceAudit: true,
        }).catch(() => null);
        if (audit) {
          domain = audit.domain || '';
          if (audit.factoryStatus === 'SELF_MANUFACTURER' || audit.factoryStatus === 'EXCLUDED_GIANT') {
            excludedGiant = true;
            icpSegment = audit.factoryStatus;
            steps.push(
              audit.factoryStatus === 'SELF_MANUFACTURER'
                ? `自有工厂核验拦截：${audit.factoryEvidence}`
                : `跨国巨头归属核验拦截：${audit.factoryEvidence}`,
            );
          } else {
            steps.push(
              audit.websiteVerified
                ? `官网 ${audit.domain} 已核验 · 生产模式待核实（${audit.factoryAuditMethod === 'WEBSITE_SUBPAGES' ? `已巡检 ${audit.checkedSubpages.length} 个关于/FAQ子页` : '已核验主页'}）`
                : `官网未核验 · 生产模式未知`,
            );
          }
        }
      }
    }

    if (!excludedGiant) {
      const displayBrand = cleanDisplayBrandName(resolvedName, domain);
      const customsEnabled = (
        await pool.query<{ enabled: boolean }>(
          "SELECT enabled FROM source_connectors WHERE workspace_id = $1 AND connector_type = 'CUSTOMS_BOL_ENGINE'",
          [workspaceId],
        )
      ).rows[0]?.enabled;

      // Parallelize all 5 independent intelligence enrichment channels for ~4-5x faster 60s Deep Dive
      const [bolCount, metaAd, amz, pubPain, ppl] = await Promise.all([
        customsEnabled
          ? probePublicCustomsIndex(pool, workspaceId, brandId, resolvedName, [], {
              deepRender: true,
            }).catch(() => 0)
          : Promise.resolve(0),
        isBrowserFetchEnabled()
          ? enrichBrandMetaAdLibrary(pool, workspaceId, {
              id: brandId,
              canonicalName: resolvedName,
              domain: domain || null,
            }).catch(() => null)
          : Promise.resolve(null),
        enrichBrandAmazonReviews(pool, workspaceId, brandId, displayBrand, asin || undefined).catch(() => null),
        enrichBrandPublicReviewPain(pool, workspaceId, brandId, displayBrand).catch(() => 0),
        runPeopleWaterfallForBrand(pool, workspaceId, {
          id: brandId,
          canonicalName: resolvedName,
          domain: domain || null,
          icpSegment,
        }).catch(() => ({
          foundCount: 0,
          deliverableCount: 0,
          usedApollo: false,
          usedIcypeas: false,
          usedFullEnrich: false,
          usedProspeo: false,
          usedHunter: false,
          secMatched: false,
          ukChMatched: false,
          legalHits: 0,
          learnedPattern: null,
          offSiteHits: 0,
          permutedDeliverable: 0,
        })),
      ]);

      if (bolCount > 0) {
        steps.push(
          `海关来源命中 ${bolCount} 条记录或供应商线索${isBrowserFetchEnabled() ? '（含 CloakBrowser 深挖）' : ''}`,
        );
      }
      if (metaAd?.matched) {
        steps.push(
          metaAd.activeAdCount !== null
            ? `Meta Ad Library 实时核验：${metaAd.activeAdCount} 条美国活跃广告${metaAd.usedBrowser ? '（CloakBrowser 实测）' : ''}`
            : `Meta Ad Library 定位官方广告主主页 (Page #${metaAd.pageId})`,
        );
      }
      if (amz?.amazonUrl) {
        steps.push(
          amz.mode === 'AISA_DATAFORSEO'
            ? `AIsa API (DataForSEO) Amazon 深度分析: 解析 ${amz.reviewsParsed} 条评论，提取 ${amz.signalsCreated} 簇痛点`
            : `匹配 Amazon 店铺在售商品页 (${amz.amazonUrl})`,
        );
      }
      if (pubPain > 0) steps.push(`公开社区/评价痛点探测命中 ${pubPain} 簇真实质量反馈`);

      const contactExtras: string[] = [];
      if (ppl.usedFullEnrich) contactExtras.push('FullEnrich 瀑布流已触发');
      if (ppl.usedIcypeas) contactExtras.push('Icypeas 已触发');
      if (ppl.secMatched) contactExtras.push('SEC Form D 总部/高管已命中');
      if (ppl.ukChMatched) contactExtras.push('英国 Companies House 董事已命中');
      if (ppl.legalHits > 0) contactExtras.push(`法律/Impressum/团队页命中 ${ppl.legalHits} 条`);
      if (ppl.offSiteHits > 0) contactExtras.push(`站外PR/社媒命中 ${ppl.offSiteHits} 条`);
      if (ppl.learnedPattern) contactExtras.push(`已学得域名邮箱规律 ${ppl.learnedPattern}`);
      if (ppl.permutedDeliverable > 0) contactExtras.push(`姓名推演实测通过 ${ppl.permutedDeliverable} 个`);
      steps.push(
        `关键人瀑布流: 发现 ${ppl.foundCount} 条联系人线索 (${ppl.deliverableCount} 个可投递核验${
          contactExtras.length ? ` · ${contactExtras.join(' · ')}` : ''
        })`,
      );
    }

    const score = await recalculateBrandOpportunity(pool, workspaceId, brandId);
    const oppRow = (
      await pool.query<{ id: string; total_score: number; status: string }>(
        'SELECT id, total_score, status FROM opportunities WHERE workspace_id = $1 AND brand_id = $2',
        [workspaceId, brandId],
      )
    ).rows[0];

    if (oppRow && !excludedGiant && oppRow.status !== 'DISQUALIFIED') {
      await generateOpportunityPitch(pool, workspaceId, oppRow.id);
      steps.push('已生成带事实引用胶囊的双通道开发信草稿');
    }

    await recomputeConnectorAttributionStats(pool, workspaceId);

    return {
      opportunityId: oppRow?.id || null,
      brandId,
      brandName: resolvedName,
      icpSegment,
      excludedGiant,
      totalScore: score?.totalScore ?? oppRow?.total_score ?? 0,
      status: oppRow?.status || (excludedGiant ? 'DISQUALIFIED' : 'WATCHLIST'),
      steps,
    };
  });
}

/** One-click re-enrichment for an existing opportunity battlecard (storefront, review pain, contacts, score, pitch). */
export async function refreshOpportunityIntelligence(
  pool: pg.Pool,
  workspaceId: string,
  opportunityId: string,
): Promise<{ brandName: string; totalScore: number; steps: string[] }> {
  const row = (
    await pool.query<{ brand_id: string; canonical_name: string; normalized_domain: string | null; website: string; icp_segment: string }>(
      `SELECT o.brand_id, b.canonical_name, b.normalized_domain, b.website, b.icp_segment
       FROM opportunities o
       JOIN brands b ON b.id = o.brand_id AND b.workspace_id = o.workspace_id
       WHERE o.id = $1 AND o.workspace_id = $2`,
      [opportunityId, workspaceId],
    )
  ).rows[0];
  if (!row) throw new Error('商机不存在');

  const target = row.normalized_domain || row.website || row.canonical_name;
  const res = await deepDiveTarget(pool, workspaceId, target);
  return { brandName: res.brandName, totalScore: res.totalScore, steps: res.steps };
}

export async function runConnectorSync(
  pool: pg.Pool,
  workspaceId: string,
  connectorType: string,
  triggerMode: 'RADAR' | 'DEEP_DIVE' | 'IMPORT' | 'MANUAL' = 'MANUAL',
  existingRunId?: string,
  syncOptions?: GlobalCountryPodSyncOptions,
): Promise<{
  runId: string;
  status: 'SUCCEEDED' | 'PARTIAL' | 'FAILED';
  metrics: Record<string, unknown>;
  errorMessage: string;
}> {
  const targetHint =
    connectorType === 'GLOBAL_COUNTRY_POD_RANKINGS' && syncOptions?.countries?.length
      ? `${syncOptions.countries.join(',')} (#${syncOptions.rankMin ?? 10}-#${syncOptions.rankMax ?? 50})`
      : '';
  const runId =
    existingRunId ||
    (
      await pool.query<{ id: string }>(
        `INSERT INTO source_sync_runs (workspace_id, connector_type, trigger_mode, target_hint, status)
         VALUES ($1, $2, $3, $4, 'RUNNING') RETURNING id`,
        [workspaceId, connectorType, triggerMode, targetHint],
      )
    ).rows[0].id;

  let status: 'SUCCEEDED' | 'PARTIAL' | 'FAILED' = 'SUCCEEDED';
  let metrics: Record<string, unknown> = {};
  let errorMessage = '';

  // Manual and scheduled runs share one cursor per source and workspace.
  let lock: pg.PoolClient | undefined;
  const lockKey = `${workspaceId}:${connectorType}`;
  try {
    lock = await pool.connect();
    const { rows } = await lock.query<{ acquired: boolean }>(
      'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired', [lockKey],
    );
    if (!rows[0].acquired) throw new Error('该数据源已有采集任务正在运行，已跳过重复请求');
    const searchRuntime = await syncSearchRuntimeFromWorkspace(pool, workspaceId);
    await runWithSearchRuntime(searchRuntime.runtimeConfig, async () => {
      let brandIds: string[] = [];
      let errors: string[] = [];

      let discovery: DiscoveryBatch | undefined;
      const sources: Record<string, () => Promise<DiscoveryBatch & {
        discovered: number; qualified: number; excludedGiants: number; errors: string[];
      }>> = {
        EWG_CLEANING_VERIFIED: () => runEwgCleaningSync(pool, workspaceId, 14),
        FAIRE_CROWDFUND_RADAR: () => runFaireCrowdfundSync(pool, workspaceId, 16),
        CLEANING_NEWS_FUNDING_RSS: () => runCleaningNewsFundingSync(pool, workspaceId, 12),
        HIRING_INTENT_RADAR: () => runHiringIntentRadar(pool, workspaceId, 14),
        TRADE_SHOW_NEW_RELEASES: () => runTradeShowAndNewReleasesSync(pool, workspaceId, 16),
        CPSC_RECALL_MONITOR: () => runCpscRecallMonitorSync(pool, workspaceId, 14),
        SHOPIFY_STOREFRONT_PROBE: () => runShopifyDiscoveryRadar(pool, workspaceId, 18),
        SPECIALTY_RETAIL_DIRECTORY: () => runSpecialtyRetailSync(pool, workspaceId, 24),
        USPTO_TRADEMARK_MONITOR: () => runUsptoTrademarkSync(pool, workspaceId, 16),
        CUSTOMS_BOL_ENGINE: () => runCustomsPublicRadar(pool, workspaceId, 10),
      };

      if (connectorType === 'GLOBAL_COUNTRY_POD_RANKINGS') {
        const res = await runGlobalCountryPodRankings(pool, workspaceId, syncOptions || {});
        discovery = res;
        errors = res.errors;
        metrics = {
          countries: res.countriesProcessed, discovered: res.discovered, excluded_giants: res.excludedGiants,
          filtered_white_labels: res.filteredWhiteLabels, per_country: res.perCountrySummary,
        };
      } else if (sources[connectorType]) {
        const res = await sources[connectorType]();
        discovery = res;
        errors = res.errors;
        metrics = { discovered: res.discovered, excluded_giants: res.excludedGiants };
      } else if (connectorType === 'META_AD_LIBRARY_RADAR') {
        const res = await runMetaAdLibraryRadar(pool, workspaceId, 14);
        brandIds = res.brandIds;
        errors = res.errors;
        metrics = { targeted_brands: res.discovered, qualified: res.qualified };
      } else if (connectorType === 'EPA_USDA_REGISTRY') {
        const res = await runEpaRegistrySync(pool, workspaceId, 25);
        discovery = res;
        errors = res.errors;
        metrics = { total_partners_parsed: res.totalPartnersParsed, excluded_giants: res.excludedGiants };
      } else if (connectorType === 'GOV_CONTRACT_BUYERS') {
        const res = await runGovContractBuyersSync(pool, workspaceId, 15);
        discovery = res;
        errors = res.errors;
        metrics = { total_awards_scanned: res.totalAwardsScanned, excluded_giants: res.excludedGiants, page: res.page, next_page: res.nextPage };
      } else if (connectorType === 'DATAFORSEO_AMAZON') {
        const res = await runDataForSeoAmazonRadar(pool, workspaceId, 3);
        discovery = res;
        errors = res.errors;
        metrics = { mode: res.mode, discovered: res.discovered, excluded_giants: res.excludedGiants };
      } else if (
        connectorType === 'APOLLO_PEOPLE_WATERFALL' ||
        connectorType === 'ICYPEAS_EMAIL_FINDER' ||
        connectorType === 'FULLENRICH_WATERFALL' ||
        connectorType === 'PROSPEO_EMAIL_FINDER' ||
        connectorType === 'HUNTER_DOMAIN_FINDER'
      ) {
        const missingContacts = await pool.query<{ id: string; canonical_name: string; normalized_domain: string | null; estimated_headcount: number | null; icp_segment: string }>(
          `SELECT b.id, b.canonical_name, b.normalized_domain, b.estimated_headcount, b.icp_segment
           FROM opportunities o
           JOIN brands b ON b.id = o.brand_id
           WHERE o.workspace_id = $1 AND o.status IN ('HIGH_FIT_NEEDS_CONTACT', 'READY_FOR_BATTLE')
             AND b.normalized_domain IS NOT NULL AND b.metadata->>'website_verified' = 'true'
             AND (SELECT count(*) FROM eligible_contacts c WHERE c.brand_id = b.id
                  AND c.email <> '' AND c.deliverability = 'DELIVERABLE' AND c.tenure_status = 'ACTIVE_CONFIRMED'
                  AND c.seniority_role IN ('FOUNDER','OPS_SUPPLY_CHAIN','SOURCING','PRODUCT_DEV','BUYER')) < 2
           ORDER BY (o.status = 'HIGH_FIT_NEEDS_CONTACT') DESC, o.total_score DESC LIMIT 12`,
          [workspaceId],
        );
        let enriched = 0;
        let deliverables = 0;
        let secMatchedCount = 0;
        await mapWithConcurrency(missingContacts.rows, 4, async (b) => {
          const res = await runPeopleWaterfallForBrand(pool, workspaceId, {
            id: b.id,
            canonicalName: b.canonical_name,
            domain: b.normalized_domain,
            estimatedHeadcount: b.estimated_headcount,
            icpSegment: b.icp_segment,
          });
          if (res.foundCount > 0) enriched++;
          deliverables += res.deliverableCount;
          if (res.secMatched) secMatchedCount++;
          brandIds.push(b.id);
        });
        metrics = {
          targeted_brands: missingContacts.rows.length,
          contacts_enriched: enriched,
          deliverable_emails: deliverables,
          sec_matched: secMatchedCount,
        };
      } else if (connectorType === 'SEC_EDGAR_FORM_D') {
        const targets = await pool.query<{ id: string; canonical_name: string; normalized_domain: string | null; aliases: string[] }>(
          `SELECT b.id, b.canonical_name, b.normalized_domain, b.aliases
           FROM opportunities o
           JOIN brands b ON b.id = o.brand_id
           WHERE o.workspace_id = $1 AND o.status <> 'DISQUALIFIED'
             AND b.icp_segment NOT IN ('EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'REJECTED')
             AND b.hq_country IN ('US', '')
             AND (b.metadata->>'sec_cik' IS NULL OR o.status = 'HIGH_FIT_NEEDS_CONTACT')
           ORDER BY o.total_score DESC LIMIT 12`,
          [workspaceId],
        );
        let secMatched = 0;
        let offSiteContacts = 0;
        await mapWithConcurrency(targets.rows, 4, async (b) => {
          const [sec, ext] = await Promise.all([
            lookupSecFormDForBrand(pool, workspaceId, b.id, b.canonical_name, {
              domain: b.normalized_domain,
              aliases: b.aliases || [],
            }).catch(() => null),
            discoverExternalPrSocialContacts(
              pool,
              workspaceId,
              b.id,
              b.canonical_name,
              b.normalized_domain,
              isCustomerSupportEmail,
            ).catch(() => ({ hitsCount: 0, contactsUpserted: 0 })),
          ]);
          if (sec?.matched) secMatched++;
          offSiteContacts += ext.contactsUpserted;
          if (sec?.matched || ext.contactsUpserted > 0) {
            brandIds.push(b.id);
          }
        });
        metrics = { targeted_brands: targets.rows.length, sec_form_d_matched: secMatched, off_site_contacts: offSiteContacts };
      } else if (connectorType === 'MILLIONVERIFIER_VALIDATOR' || connectorType === 'BOUNCEBAN_CATCHALL_VERIFIER') {
        const statusFilter =
          connectorType === 'BOUNCEBAN_CATCHALL_VERIFIER'
            ? "deliverability IN ('UNCHECKED', 'MX_VALID', 'CATCH_ALL')"
            : "deliverability IN ('UNCHECKED', 'MX_VALID')";
        const toCheck = await pool.query<{ id: string; email: string; brand_id: string }>(
          `SELECT id, email, brand_id FROM contacts
           WHERE workspace_id = $1 AND email <> '' AND COALESCE(rejected_by_user, FALSE) = FALSE AND ${statusFilter}
             AND (verified_at IS NULL OR verified_at < NOW() - INTERVAL '7 days')
             AND NOT EXISTS (SELECT 1 FROM opportunities o WHERE o.brand_id = contacts.brand_id AND o.status = 'DISQUALIFIED')
           ORDER BY verified_at ASC NULLS FIRST, id
           LIMIT 25`,
          [workspaceId],
        );
        let valid = 0;
        let deliverable = 0;
        await mapWithConcurrency(toCheck.rows, 4, async (c) => {
          const res = await verifyEmailDeliverability(pool, workspaceId, c.email);
          await pool.query(
            `UPDATE contacts
             SET deliverability = $2,
                 confidence_score = CASE WHEN $2 = 'DELIVERABLE' THEN GREATEST(COALESCE(confidence_score,50),92) WHEN $2 = 'INVALID' THEN 0 ELSE COALESCE(confidence_score,55) END,
                 verified_at = NOW()
             WHERE id = $1`,
            [c.id, res],
          );
          if (res === 'DELIVERABLE') deliverable++;
          if (['DELIVERABLE', 'MX_VALID', 'CATCH_ALL'].includes(res)) valid++;
          brandIds.push(c.brand_id);
        });
        metrics = { checked: toCheck.rows.length, deliverable, deliverable_or_valid: valid };
      } else {
        throw new Error(`Unsupported connector: ${connectorType}`);
      }

      if (discovery) {
        // Resume evidence saved just before an interruption, without counting it as a new brand.
        const pending = await pool.query<{ brand_id: string }>(
          `SELECT DISTINCT brand_id FROM source_candidates
           WHERE workspace_id = $1 AND connector_type = $2 AND needs_scoring`, [workspaceId, connectorType],
        );
        brandIds = [...discovery.brandIds, ...pending.rows.map(row => row.brand_id)];
        const { skipped, filtered, deferred, failed } = discovery;
        Object.assign(metrics, { skipped, filtered, deferred, failed });
      }
      const customsEnabled = (
        await pool.query<{ enabled: boolean }>(
          "SELECT enabled FROM source_connectors WHERE workspace_id = $1 AND connector_type = 'CUSTOMS_BOL_ENGINE'",
          [workspaceId],
        )
      ).rows[0]?.enabled;
      const fin = await finalizeBrandsPipeline(pool, workspaceId, brandIds, {
        createdIds: discovery?.createdIds,
        enrichContacts: !!discovery,
        enrichCustoms: Boolean(customsEnabled) && connectorType !== 'CUSTOMS_BOL_ENGINE',
        enrichAmazon:
          connectorType !== 'DATAFORSEO_AMAZON' &&
          connectorType !== 'GOV_CONTRACT_BUYERS' &&
          connectorType !== 'GLOBAL_COUNTRY_POD_RANKINGS',
        enrichPublicPain: !!discovery,
      });

      metrics = { ...metrics, ...fin, errors: errors.length };
      if (discovery) {
        if (brandIds.length) await pool.query(
          `UPDATE source_candidates SET needs_scoring = FALSE WHERE workspace_id = $1 AND connector_type = $2
           AND needs_scoring AND brand_id = ANY($3::uuid[])`, [workspaceId, connectorType, brandIds],
        );
        metrics.qualified = fin.new_qualified;
        metrics.filtered = discovery.filtered + fin.excluded;
      }
      if (errors.length > 0) {
        status = 'PARTIAL';
        errorMessage = errors.slice(0, 5).join(' | ');
      }
    });
  } catch (err) {
    status = 'FAILED';
    errorMessage = err instanceof Error ? err.message : String(err);
  }

  try {
    await (lock ?? pool).query(
      `UPDATE source_sync_runs
       SET status = $2, metrics = $3::jsonb, error_message = $4, finished_at = NOW()
       WHERE id = $1`,
      [runId, status, JSON.stringify(metrics), errorMessage],
    );
  } finally {
    // Close this session only after publishing the cursor; never put a locked client back in the pool.
    lock?.release(true);
  }

  await pool.query(
    `UPDATE source_connectors
     SET last_sync_at = NOW(), last_status = $3, last_error = $4, updated_at = NOW()
     WHERE workspace_id = $1 AND connector_type = $2`,
    [workspaceId, connectorType, status, errorMessage],
  );

  return { runId, status, metrics, errorMessage };
}

/** Kick off a connector sync in the background and immediately return the tracking runId (prevents HTTP timeouts). */
export async function startConnectorSyncAsync(
  pool: pg.Pool,
  workspaceId: string,
  connectorType: string,
  triggerMode: 'RADAR' | 'DEEP_DIVE' | 'IMPORT' | 'MANUAL' = 'MANUAL',
  syncOptions?: GlobalCountryPodSyncOptions,
): Promise<{ runId: string; status: 'RUNNING' }> {
  const targetHint =
    connectorType === 'GLOBAL_COUNTRY_POD_RANKINGS' && syncOptions?.countries?.length
      ? `${syncOptions.countries.join(',')} (#${syncOptions.rankMin ?? 10}-#${syncOptions.rankMax ?? 50})`
      : '';
  const ins = await pool.query<{ id: string }>(
    `INSERT INTO source_sync_runs (workspace_id, connector_type, trigger_mode, target_hint, status)
     VALUES ($1, $2, $3, $4, 'RUNNING') RETURNING id`,
    [workspaceId, connectorType, triggerMode, targetHint],
  );
  const runId = ins.rows[0].id;
  void runConnectorSync(pool, workspaceId, connectorType, triggerMode, runId, syncOptions).catch((err) => {
    console.error(`[sync-async ${connectorType}]`, err);
  });
  return { runId, status: 'RUNNING' };
}
