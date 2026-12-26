import { DEFAULT_WORKSPACE_SLUG, ensureSchemaAndSeed } from './migrate.ts';
import { closePool, getPool, withTransaction } from './pool.ts';
import {
  classifyEmailAddress,
  cleanCanonicalBrandName,
  cleanDisplayBrandName,
  detectGiantParent,
  detectIndustrialCleaningEntity,
  detectSelfManufacturer,
  doesEmailMatchNamedPerson,
  inferCountryFromCcTld,
  inferMarketCountry,
  isGarbageOrGenericBrandName,
  isHardGenericEmailLocal,
  isNonBrandDirectoryHost,
  normalizeDomain,
} from '../lib/entity-gate.ts';
import { mapTitleToSeniority, verifyOpportunityContacts } from '../connectors/people-waterfall.ts';
import { auditStoredCompanyLinkedinUrl } from '../lib/entity-resolver.ts';
import { isOffIndustrySecEntity, isSecEntityMatchingBrand } from '../connectors/sec-edgar.ts';
import { isPromoOrNonCoreSkuTitle } from '../connectors/shopify-probe.ts';
import { validateAmazonProductCandidate } from '../connectors/dataforseo.ts';
import { generateOpportunityPitch } from '../lib/pitch.ts';
import { recalculateBrandOpportunity } from '../lib/scoring.ts';
import { recomputeConnectorAttributionStats } from '../services/pipeline.ts';

const OFF_INDUSTRY_LINKEDIN_TITLE_RE =
  /\b(home\s*healthcare|home\s*health\s*care|team\s+love\s+home\s+care|wrapped\s+n\s+love\s+home\s+care|cna\b|registered\s+nurse|lpn\b|assisted\s+living|elderly\s+care|hospice|sports\s*wear|sportswear|itw\s+permatex|gasket|sealant|automotive\s+aftermarket|motorsport|causam\s+enterprises|ntrl\s+co|n\.t\.r\.l\s+company|editing\s+ai|content\s+editing|outsourced\s+content|proofread(?:ing|er)?|copyedit(?:ing|or)?|owner\s+and\s+editor|freelance\s+editor|head\s+baker|bakery|bread\s+co\.?|zero\s+proofed|zero[- ]?proof|proofed\s+right|freddie\s+mac|aera\s+technology)\b/i;

async function main() {
  const refreshPitches = process.argv.includes('--refresh-pitches');
  const deepClean = process.argv.includes('--deep-clean');
  const verifyContacts = process.argv.includes('--verify-contacts');
  const verifyLimitArg = process.argv.find((a) => a.startsWith('--verify-limit='));
  const verifyLimit = verifyLimitArg ? Math.max(1, Number(verifyLimitArg.split('=')[1]) || 60) : 80;

  const pool = getPool();
  try {
    // This path is for a migrated database. Do not run seed/cleanup, paid enrichment, or draft generation.
    const dryRun = process.argv.includes('--dry-run');
    if (dryRun || process.argv.includes('--scores-only')) {
      if (deepClean || refreshPitches || verifyContacts) throw new Error('仅重算评分不能同时执行清理、联系人核验或重写草稿');
      const result = await withTransaction(pool, async client => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        if (dryRun) await client.query('SAVEPOINT preview');
        const { rows } = await client.query<{ workspace_id: string; brand_id: string; status: string }>(
          `SELECT o.workspace_id, o.brand_id, o.status FROM opportunities o
           JOIN workspaces w ON w.id = o.workspace_id JOIN brands b ON b.workspace_id = w.id AND b.id = o.brand_id
           WHERE w.slug = $1 AND o.status IN ('READY_FOR_BATTLE','HIGH_FIT_NEEDS_CONTACT','WATCHLIST')
             AND b.icp_segment NOT IN ('EXCLUDED_GIANT','SELF_MANUFACTURER','REJECTED') ORDER BY o.id`,
          [DEFAULT_WORKSPACE_SLUG],
        );
        const transitions: Record<string, number> = {};
        for (const row of rows) {
          const score = await recalculateBrandOpportunity(client, row.workspace_id, row.brand_id);
          if (!score) throw new Error('商机状态异常，已中止重算');
          const key = `${row.status} -> ${score.targetStatus}`;
          transitions[key] = (transitions[key] || 0) + 1;
        }
        const review = await client.query(
          `SELECT channel, count(*)::int AS drafts FROM drafts_needing_review r
           JOIN workspaces w ON w.id = r.workspace_id WHERE w.slug = $1 GROUP BY channel`, [DEFAULT_WORKSPACE_SLUG],
        );
        if (dryRun) await client.query('ROLLBACK TO SAVEPOINT preview');
        return { dryRun, scored: rows.length, transitions, needsReview: review.rows };
      });
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    const { workspaceId } = await ensureSchemaAndSeed(pool);

    const brands = await pool.query<{
      id: string;
      canonical_name: string;
      normalized_domain: string | null;
      linkedin_url: string;
      aliases: string[];
      hq_country: string;
      icp_segment: string;
      metadata: Record<string, unknown>;
      ranked_country: string | null;
    }>(
      `SELECT b.id, b.canonical_name, b.normalized_domain, b.linkedin_url, b.aliases, b.hq_country, b.icp_segment, b.metadata,
              (SELECT bmr.country_code FROM brand_market_rankings bmr
               WHERE bmr.brand_id = b.id AND bmr.workspace_id = b.workspace_id
               ORDER BY bmr.raw_rank ASC LIMIT 1) AS ranked_country
       FROM brands b WHERE b.workspace_id = $1`,
      [workspaceId],
    );

    let cleanedNames = 0;
    let updatedCountries = 0;
    let newlyBlockedGiants = 0;
    let newlyBlockedNoiseOrIndustrial = 0;
    let restoredDomains = 0;
    let clearedMisboundCompanyLinkedin = 0;
    let purgedBadSecMatches = 0;
    let droppedThirdPartyOrPlaceholderEmails = 0;
    let droppedIrrelevantOrHomonymContacts = 0;
    let reclassifiedContacts = 0;
    let droppedInvalidAmazonSkus = 0;
    let recategorizedAmazonSkus = 0;
    let cleanedDuplicateOrPromoSignals = 0;

    for (const b of brands.rows) {
      let cleanedName = cleanCanonicalBrandName(b.canonical_name);
      let effectiveDomain = b.normalized_domain;
      const meta = b.metadata || {};

      // Deep-clean: upgrade descriptive USPTO wordmark names to clean owner brand name when available
      if (deepClean && typeof meta.trademark_owner === 'string' && meta.trademark_owner.trim()) {
        if (
          isGarbageOrGenericBrandName(cleanedName).isGarbage ||
          /\b(?:laundry\s+(?:detergent\s+)?(?:pods?|sheets?|pacs?)|dishwasher\s+(?:pods?|tablets?))\b/i.test(cleanedName)
        ) {
          const upgraded = cleanDisplayBrandName(meta.trademark_owner, effectiveDomain);
          if (upgraded && upgraded.length >= 3) cleanedName = upgraded;
        }
      }

      // Deep-clean: wipe any free webmail domain accidentally stored as brand normalized_domain (e.g. gmail.com)
      if (deepClean && effectiveDomain && isNonBrandDirectoryHost(effectiveDomain)) {
        effectiveDomain = null;
        await pool.query(
          `UPDATE brands SET normalized_domain = NULL, website = '', updated_at = NOW() WHERE id = $1`,
          [b.id],
        );
        await pool.query(
          `DELETE FROM contacts
           WHERE workspace_id = $1 AND brand_id = $2
             AND source_provider LIKE '%EMAIL_PERMUTATOR%'
             AND email ~ '@(?:gmail|googlemail|yahoo|hotmail|outlook|icloud|aol|protonmail)\\.'`,
          [workspaceId, b.id],
        );
      }

      // Deep-clean: restore domains that were wiped due to transient HTTP_403 or NO_INDUSTRY_RELEVANCE despite having verified storefront SKUs
      if (deepClean && !effectiveDomain) {
        const skuUrlRow = (
          await pool.query<{ product_url: string }>(
            `SELECT product_url FROM brand_skus
             WHERE workspace_id = $1 AND brand_id = $2
               AND channel IN ('SHOPIFY', 'WOOCOMMERCE')
               AND product_url LIKE 'http%'
             LIMIT 1`,
            [workspaceId, b.id],
          )
        ).rows[0];
        let recovered = skuUrlRow ? normalizeDomain(skuUrlRow.product_url) : '';
        if (!recovered && /^CLEARED_(?:NO_INDUSTRY_RELEVANCE|HTTP_403|HTTP_429|WAF)/.test(String(meta.website_verification_reason || ''))) {
          const emailDomRow = (
            await pool.query<{ email: string }>(
              `SELECT email FROM contacts
               WHERE workspace_id = $1 AND brand_id = $2
                 AND email <> '' AND source_provider LIKE '%STOREFRONT_PAGE%'
               LIMIT 1`,
              [workspaceId, b.id],
            )
          ).rows[0];
          const fromEmail = emailDomRow?.email ? normalizeDomain(emailDomRow.email.split('@')[1] || '') : '';
          if (fromEmail && !isNonBrandDirectoryHost(fromEmail)) recovered = fromEmail;
        }
        if (recovered && !isNonBrandDirectoryHost(recovered)) {
          const clash = await pool.query<{ id: string }>(
            'SELECT id FROM brands WHERE workspace_id = $1 AND normalized_domain = $2 AND id <> $3 LIMIT 1',
            [workspaceId, recovered, b.id],
          );
          if (clash.rows.length === 0) {
            effectiveDomain = recovered;
            restoredDomains++;
            await pool.query(
              `UPDATE brands SET
                 normalized_domain = $2,
                 website = $3,
                 metadata = COALESCE(metadata, '{}'::jsonb) || $4::jsonb,
                 updated_at = NOW()
               WHERE id = $1`,
              [
                b.id,
                recovered,
                `https://${recovered}`,
                JSON.stringify({ website_verified: true, website_verification_reason: 'RESTORED_FROM_STOREFRONT_EVIDENCE' }),
              ],
            );
          }
        }
      }

      const rawCurrency = typeof meta.store_currency === 'string' ? meta.store_currency : null;
      const fxConverted = Boolean(meta.store_currency_fx_converted);
      const currency = fxConverted ? null : rawCurrency;
      const hqAddr = String(meta.hq_address || '');
      const metaMarket = typeof meta.market_country === 'string' ? meta.market_country.toUpperCase() : '';
      const rankedMarket = b.ranked_country ? b.ranked_country.toUpperCase() : '';
      // Precedence: explicit ccTLD > verified ranking/market_country > HQ address/native currency
      const inferredCountry =
        inferCountryFromCcTld(effectiveDomain) ||
        rankedMarket ||
        metaMarket ||
        inferMarketCountry(effectiveDomain, currency, hqAddr);

      const giant = detectGiantParent(cleanedName, effectiveDomain || undefined);
      const selfMfg = detectSelfManufacturer(cleanedName, effectiveDomain || undefined);
      const industrial = detectIndustrialCleaningEntity(cleanedName);
      const garbage = isGarbageOrGenericBrandName(cleanedName);

      if (cleanedName !== b.canonical_name) cleanedNames++;
      if (inferredCountry !== b.hq_country) updatedCountries++;

      let nextSegment = b.icp_segment;
      let nextParent = '';
      let nextExclusion = '';
      if (giant.isGiant) {
        if (b.icp_segment !== 'EXCLUDED_GIANT') newlyBlockedGiants++;
        nextSegment = 'EXCLUDED_GIANT';
        nextParent = giant.parent;
        nextExclusion = giant.reason;
      } else if (selfMfg.isSelfMfg) {
        if (b.icp_segment !== 'SELF_MANUFACTURER') newlyBlockedNoiseOrIndustrial++;
        nextSegment = 'SELF_MANUFACTURER';
        nextExclusion = selfMfg.reason;
      } else if (deepClean && industrial.isIndustrial) {
        if (b.icp_segment !== 'REJECTED') newlyBlockedNoiseOrIndustrial++;
        nextSegment = 'REJECTED';
        nextExclusion = industrial.reason;
      } else if (deepClean && garbage.isGarbage && !effectiveDomain) {
        if (b.icp_segment !== 'REJECTED') newlyBlockedNoiseOrIndustrial++;
        nextSegment = 'REJECTED';
        nextExclusion = garbage.reason;
      }

      // Deep-clean: clear misbound / off-industry / homonym company LinkedIn URLs on brands
      if (deepClean && b.linkedin_url) {
        const liAudit = auditStoredCompanyLinkedinUrl({
          brandName: cleanedName,
          domain: effectiveDomain,
          linkedinUrl: b.linkedin_url,
        });
        if (!liAudit.valid) {
          clearedMisboundCompanyLinkedin++;
          await pool.query(
            `UPDATE brands SET linkedin_url = '', updated_at = NOW() WHERE id = $1`,
            [b.id],
          );
        }
      }

      await pool.query(
        `UPDATE brands SET
           canonical_name = $2,
           hq_country = $3,
           icp_segment = $4,
           parent_company = CASE WHEN $5 <> '' AND parent_company = '' THEN $5 ELSE parent_company END,
           exclusion_reason = CASE WHEN $6 <> '' THEN $6 ELSE exclusion_reason END,
           updated_at = NOW()
         WHERE id = $1`,
        [b.id, cleanedName, inferredCountry, nextSegment, nextParent, nextExclusion],
      );

      // Deep-clean: purge misattributed SEC Form D matches (foreign brands, off-industry homonyms, disqualified giants)
      if (deepClean) {
        const secEntityName = typeof meta.sec_entity_name === 'string' ? meta.sec_entity_name : '';
        const hasSec = Boolean(meta.sec_cik || secEntityName);
        if (hasSec) {
          const domCc = inferCountryFromCcTld(effectiveDomain);
          const foreignBrand = (inferredCountry && inferredCountry !== 'US') || Boolean(domCc && domCc !== 'US');
          const domStem = (effectiveDomain || '').replace(/^www\./i, '').split('.')[0]?.replace(/[-_]+/g, ' ') || '';
          const candidateNames = [cleanedName, ...(b.aliases || []), domStem].filter(Boolean);
          const nameMatches = secEntityName ? candidateNames.some((n) => isSecEntityMatchingBrand(secEntityName, n)) : false;
          const offIndustry = secEntityName ? isOffIndustrySecEntity(secEntityName, '') : false;
          const isExcludedBrand = ['EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'REJECTED'].includes(nextSegment);

          if (foreignBrand || !nameMatches || offIndustry || isExcludedBrand) {
            purgedBadSecMatches++;
            await pool.query(
              `DELETE FROM commercial_signals
               WHERE workspace_id = $1 AND brand_id = $2 AND source_connector_type = 'SEC_EDGAR_FORM_D'`,
              [workspaceId, b.id],
            );
            await pool.query(
              `DELETE FROM contacts
               WHERE workspace_id = $1 AND brand_id = $2
                 AND source_provider LIKE '%SEC_EDGAR_FORM_D%'
                 AND (email = '' OR deliverability = 'UNCHECKED')`,
              [workspaceId, b.id],
            );
            await pool.query(
              `UPDATE brands
               SET metadata = metadata - 'sec_cik' - 'sec_entity_name' - 'sec_filing_url' - 'sec_revenue_range' - 'sec_total_sold_usd' - 'sec_filing_date' - 'hq_address' - 'hq_phone',
                   updated_at = NOW()
               WHERE id = $1`,
              [b.id],
            );
          }
        }
      }

      // Re-audit contacts for this brand
      const contacts = await pool.query<{
        id: string;
        full_name: string;
        job_title: string;
        seniority_role: string;
        email: string;
        deliverability: string;
        source_provider: string;
      }>(
        'SELECT id, full_name, job_title, seniority_role, email, deliverability, source_provider FROM contacts WHERE workspace_id = $1 AND brand_id = $2',
        [workspaceId, b.id],
      );

      for (const c of contacts.rows) {
        if (c.email) {
          const emailCls = classifyEmailAddress(c.email, effectiveDomain);
          if (!emailCls.accepted) {
            await pool.query('DELETE FROM contacts WHERE id = $1', [c.id]);
            droppedThirdPartyOrPlaceholderEmails++;
            continue;
          }
          const nextDeliv = emailCls.blocked ? 'CS_BLOCKED' : c.deliverability;
          const matchedNamedExec = doesEmailMatchNamedPerson(c.email, c.full_name);
          const roleFromJobTitle = mapTitleToSeniority(c.job_title);
          let nextRole = c.seniority_role;
          if (isHardGenericEmailLocal(c.email)) {
            nextRole = 'GENERIC_FALLBACK';
          } else if (matchedNamedExec) {
            // Preserve or restore executive seniority when single-part email belongs to a real named executive (e.g. ian@ for Ian Blair)
            nextRole =
              roleFromJobTitle !== 'OTHER_IRRELEVANT'
                ? roleFromJobTitle
                : c.seniority_role === 'GENERIC_FALLBACK'
                  ? 'OPS_SUPPLY_CHAIN'
                  : c.seniority_role;
          } else if (emailCls.role === 'GENERIC_FALLBACK' || emailCls.role === 'WHOLESALE_CHANNEL' || emailCls.role === 'FOUNDER') {
            nextRole = emailCls.role;
          }
          // If downgraded to generic inbox, clean up misleading "Named Corporate Contact" title
          const nextJobTitle =
            nextRole === 'GENERIC_FALLBACK' && /Named Corporate Contact|Direct Corporate Email|Off-Site Listed Contact/i.test(c.job_title)
              ? 'General Storefront Inbox'
              : c.job_title;
          if (nextRole !== c.seniority_role || nextDeliv !== c.deliverability || nextJobTitle !== c.job_title || (nextDeliv === 'DELIVERABLE' && nextRole !== 'GENERIC_FALLBACK')) {
            await pool.query(
              `UPDATE contacts
               SET seniority_role = $2, deliverability = $3, job_title = $4,
                   confidence_score = CASE
                     WHEN $2 = 'GENERIC_FALLBACK' THEN LEAST(COALESCE(confidence_score, 50), 45)
                     WHEN $3 = 'DELIVERABLE' THEN GREATEST(COALESCE(confidence_score, 50), 90)
                     ELSE COALESCE(confidence_score, 50)
                   END
               WHERE id = $1`,
              [c.id, nextRole, nextDeliv, nextJobTitle],
            );
            if (nextRole !== c.seniority_role || nextDeliv !== c.deliverability || nextJobTitle !== c.job_title) {
              reclassifiedContacts++;
            }
          }
        } else {
          // Purge OTHER_IRRELEVANT & clearly off-industry LinkedIn homonym contacts
          const role =
            c.source_provider.includes('LINKEDIN_PUBLIC_INDEX') && !c.source_provider.includes('SEC_EDGAR')
              ? mapTitleToSeniority(c.job_title)
              : c.seniority_role;
          const isOffIndustryLi =
            c.source_provider.includes('LINKEDIN_PUBLIC_INDEX') && OFF_INDUSTRY_LINKEDIN_TITLE_RE.test(c.job_title || '');
          if (deepClean && (role === 'OTHER_IRRELEVANT' || isOffIndustryLi)) {
            await pool.query('DELETE FROM contacts WHERE id = $1', [c.id]);
            droppedIrrelevantOrHomonymContacts++;
            continue;
          }
          if (role !== c.seniority_role) {
            await pool.query('UPDATE contacts SET seniority_role = $2 WHERE id = $1', [c.id, role]);
            reclassifiedContacts++;
          } else if (deepClean && c.deliverability === 'LINKEDIN_ONLY' && role !== 'OTHER_IRRELEVANT') {
            await pool.query(
              `UPDATE contacts
               SET confidence_score = GREATEST(COALESCE(confidence_score, 50), 65)
               WHERE id = $1 AND COALESCE(tenure_status, 'UNCONFIRMED') <> 'LIKELY_DEPARTED'`,
              [c.id],
            );
          }
        }
      }

      // Deep-clean: signal hygiene (remove promo/gift stockouts, downgrade 1-review signals, deduplicate repeated signals)
      if (deepClean) {
        const sigs = (
          await pool.query<{
            id: string;
            signal_type: string;
            headline: string;
            sample_size: number;
            severity_score: number;
            trust_tier: string;
          }>(
            `SELECT id, signal_type, headline, sample_size, severity_score, trust_tier
             FROM commercial_signals
             WHERE workspace_id = $1 AND brand_id = $2
             ORDER BY severity_score DESC, observed_at DESC`,
            [workspaceId, b.id],
          )
        ).rows;

        const seenSigKeys = new Set<string>();
        for (const s of sigs) {
          if (s.signal_type === 'STOCKOUT_DELAY' && isPromoOrNonCoreSkuTitle(s.headline)) {
            await pool.query('DELETE FROM commercial_signals WHERE id = $1', [s.id]);
            cleanedDuplicateOrPromoSignals++;
            continue;
          }

          // Deduplicate repeated headlines, repeated CATEGORY_GAP, and repeated LOCAL_MARKET_TOP_50 per country
          let dedupBucket = `${s.signal_type}::${s.headline.trim().toLowerCase()}`;
          if (s.signal_type === 'CATEGORY_GAP' || s.signal_type === 'STOREFRONT_ACTIVE_SKU') {
            dedupBucket = `${s.signal_type}::SINGLETON`;
          } else if (s.signal_type === 'LOCAL_MARKET_TOP_50') {
            const countryPrefix = s.headline.split('洗衣凝珠榜')[0]?.trim() || s.headline.slice(0, 12);
            dedupBucket = `${s.signal_type}::${countryPrefix}`;
          }
          if (seenSigKeys.has(dedupBucket)) {
            await pool.query('DELETE FROM commercial_signals WHERE id = $1', [s.id]);
            cleanedDuplicateOrPromoSignals++;
            continue;
          }
          seenSigKeys.add(dedupBucket);

          // Downgrade isolated single-review defect signals so 1 review never inflates timing_signal_score
          if (
            ['DISSOLUTION_FAILURE', 'LEAKAGE', 'CLUMPING', 'PACKAGING_DAMAGE', 'PERFORMANCE_ODOR'].includes(s.signal_type) &&
            (s.sample_size <= 1 || /近\s*1\s*条抽样评价中\s*1\s*条/.test(s.headline))
          ) {
            await pool.query(
              `UPDATE commercial_signals SET trust_tier = 'INFERRED_HYPOTHESIS', severity_score = 10 WHERE id = $1`,
              [s.id],
            );
          }
        }
      }

      // Re-audit Amazon SKUs for books/containers/appliances/competitor mismatches
      const amzSkus = await pool.query<{
        id: string;
        external_sku_id: string;
        title: string;
        category: string;
        product_url: string;
      }>(
        "SELECT id, external_sku_id, title, category, product_url FROM brand_skus WHERE workspace_id = $1 AND brand_id = $2 AND channel = 'AMAZON'",
        [workspaceId, b.id],
      );
      for (const sku of amzSkus.rows) {
        const validated = validateAmazonProductCandidate({
          asin: sku.external_sku_id,
          title: sku.title,
          expectedBrandName: cleanedName,
        });
        if (!validated) {
          await pool.query('DELETE FROM brand_skus WHERE id = $1', [sku.id]);
          await pool.query(
            `UPDATE brands SET amazon_store_url = '', updated_at = NOW()
             WHERE id = $1 AND amazon_store_url = $2`,
            [b.id, sku.product_url],
          );
          droppedInvalidAmazonSkus++;
        } else if (validated.category !== sku.category || validated.title !== sku.title) {
          await pool.query(
            'UPDATE brand_skus SET category = $2, title = $3 WHERE id = $1',
            [sku.id, validated.category, validated.title],
          );
          recategorizedAmazonSkus++;
        }
      }

      await recalculateBrandOpportunity(pool, workspaceId, b.id);
    }

    // Optional live SMTP / BounceBan contact verification & safe executive email permutation across top active brands
    let verifiedBrands = 0;
    let liveDeliverableFound = 0;
    let liveInferredDeliverable = 0;
    let liveCatchAllDomains = 0;
    let liveInvalidFound = 0;

    if (verifyContacts) {
      const targetBrands = (
        await pool.query<{ id: string }>(
          `SELECT b.id
           FROM opportunities o
           JOIN brands b ON b.id = o.brand_id
           WHERE o.workspace_id = $1
             AND o.status IN ('READY_FOR_BATTLE', 'HIGH_FIT_NEEDS_CONTACT')
             AND b.normalized_domain IS NOT NULL AND b.normalized_domain <> ''
           ORDER BY o.total_score DESC
           LIMIT $2`,
          [workspaceId, verifyLimit],
        )
      ).rows;

      const concurrency = 4;
      for (let i = 0; i < targetBrands.length; i += concurrency) {
        const batch = targetBrands.slice(i, i + concurrency);
        const reports = await Promise.all(
          batch.map((tb) => verifyOpportunityContacts(pool, workspaceId, tb.id).catch(() => null)),
        );
        for (let j = 0; j < reports.length; j++) {
          const rep = reports[j];
          if (!rep) continue;
          verifiedBrands++;
          liveDeliverableFound += rep.deliverable;
          liveInferredDeliverable += rep.inferredEmails;
          if (rep.domainCatchAll) liveCatchAllDomains++;
          liveInvalidFound += rep.invalid;
          await recalculateBrandOpportunity(pool, workspaceId, batch[j].id);
        }
      }
    }

    await recomputeConnectorAttributionStats(pool, workspaceId);

    let pitchesRefreshed = 0;
    let pitchesAiSucceeded = 0;
    let pitchesTemplateFallback = 0;

    if (refreshPitches) {
      const activeOpps = await pool.query<{ id: string }>(
        `SELECT id FROM opportunities
         WHERE workspace_id = $1 AND status IN ('READY_FOR_BATTLE', 'HIGH_FIT_NEEDS_CONTACT')
         ORDER BY total_score DESC`,
        [workspaceId],
      );
      const ids = activeOpps.rows.map((r) => r.id);
      const concurrency = 4;
      for (let i = 0; i < ids.length; i += concurrency) {
        const batch = ids.slice(i, i + concurrency);
        const results = await Promise.all(
          batch.map((oppId) => generateOpportunityPitch(pool, workspaceId, oppId, { stepNumber: 1 }).catch(() => null)),
        );
        for (const r of results) {
          if (!r) continue;
          pitchesRefreshed++;
          if (r.generationMode === 'AI') pitchesAiSucceeded++;
          else pitchesTemplateFallback++;
        }
      }
    }

    const summary = await pool.query<{ status: string; n: string; avg_score: string }>(
      `SELECT status, count(*)::text AS n, round(avg(total_score))::text AS avg_score
       FROM opportunities WHERE workspace_id = $1 GROUP BY status ORDER BY count(*) DESC`,
      [workspaceId],
    );

    console.log(
      JSON.stringify(
        {
          deepClean,
          cleanedNames,
          updatedCountries,
          newlyBlockedGiants,
          newlyBlockedNoiseOrIndustrial,
          restoredDomains,
          clearedMisboundCompanyLinkedin,
          purgedBadSecMatches,
          droppedThirdPartyOrPlaceholderEmails,
          droppedIrrelevantOrHomonymContacts,
          reclassifiedContacts,
          droppedInvalidAmazonSkus,
          recategorizedAmazonSkus,
          cleanedDuplicateOrPromoSignals,
          ...(verifyContacts
            ? {
                verifiedBrands,
                liveDeliverableFound,
                liveInferredDeliverable,
                liveCatchAllDomains,
                liveInvalidFound,
              }
            : {}),
          ...(refreshPitches ? { pitchesRefreshed, pitchesAiSucceeded, pitchesTemplateFallback } : {}),
          opportunityDistribution: summary.rows,
        },
        null,
        2,
      ),
    );
  } finally {
    await closePool();
  }
}

main().catch((err) => {
  console.error('[db:recalibrate] Failed:', err);
  process.exit(1);
});
