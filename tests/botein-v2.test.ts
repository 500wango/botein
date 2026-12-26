import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { ensureSchemaAndSeed } from '../server/db/migrate.ts';
import { closePool, getPool } from '../server/db/pool.ts';
import {
  getAisaAccountStatus,
  isAisaInBalanceCooldown,
  parseAisaFindWorkEmailResponse,
  parseAisaFindymailResponse,
  parseAisaFullEnrichWorkEmailResponse,
  parseAisaGoogleSearchResponse,
  parseAisaScrubbyVerifyResponse,
  parseAisaTradeCompaniesResponse,
  parseAisaTradeContactsResponse,
  parseAisaTradeShipmentsResponse,
  parseAisaVerifyEmailResponse,
} from '../server/lib/aisa-gateway.ts';
import { ingestCustomsRows, parseCustomsSpreadsheet, parseImportYetiCompanyPage } from '../server/connectors/customs-bol.ts';
import { mapEpaCategories } from '../server/connectors/epa-usda.ts';
import { classifyStorefrontSkuCategories } from '../server/connectors/shopify-probe.ts';
import {
  clearBrowserRenderCache,
  detectBlockedOrThinHtml,
  safeBrowserRender,
  setBrowserRendererForTest,
} from '../server/lib/browser-fetch.ts';
import { mapWithConcurrency, TtlLruCache } from '../server/lib/concurrency.ts';
import { scanCandidates } from '../server/lib/discovery.ts';
import { isValidLaundryPodListing } from '../server/connectors/country-pod-rankings.ts';
import {
  assessLocalBrandOrigin,
  classifyEmailAddress,
  classifyShipperType,
  cleanDisplayBrandName,
  clusterReviewDefects,
  detectAdjacentHomeScentSignal,
  detectCategoriesFromText,
  detectGiantOwnershipDisclosure,
  detectGiantParent,
  detectIndustrialCleaningEntity,
  detectSelfManufacturer,
  extractSourcingRequest,
  detectWholesaleBuyerEntity,
  doesCustomsConsigneeMatchBrand,
  inferMarketCountry,
  isGarbageOrGenericBrandName,
  isHouseholdCleaningCustomsCargo,
  normalizeCompanyName,
  normalizeDomain,
  parsePackCountAndUnitPrice,
  upsertBrandEntity,
  upsertContact,
  upsertSignal,
  upsertSku,
} from '../server/lib/entity-gate.ts';
import { aggregateGovContractBuyers } from '../server/connectors/gov-contract-buyers.ts';
import { extractFirstJsonObject, generateOpportunityPitch, validateGeneratedPitch } from '../server/lib/pitch.ts';
import {
  classifyBusinessPhone,
  classifySmtpRcptResponse,
  decodeCloudflareEmail,
  evaluateExecutiveTenureFromHits,
  formatEmailForPattern,
  learnDomainEmailPattern,
  parseLegalAndTeamContacts,
  parseUkCompaniesHouseOfficersHtml,
  parseUkCompaniesHouseSearchHtml,
} from '../server/connectors/contact-enrichment.ts';
import {
  deriveBrandSearchHint,
  extractPersonFromSearchHit,
  generateEmailPermutations,
  inferVerifiedExecutiveEmail,
  isCustomerSupportEmail,
  mapTitleToSeniority,
  normalizeLinkedinProfileUrl,
  parseBounceBanVerdict,
} from '../server/connectors/people-waterfall.ts';
import { extractHtmlMetadata, isHighPrecisionSearchQuery } from '../server/lib/ssrf.ts';
import { parseKeenableSearchResponse, shouldSkipKeylessKeenableQuery } from '../server/lib/keenable.ts';
import {
  auditStoredCompanyLinkedinUrl,
  evaluateCompanyLinkedinSearchHit,
  evaluateWebsiteContentMatch,
} from '../server/lib/entity-resolver.ts';
import {
  extractOffsiteEmailsAndNames,
  isInvestorSpvEntity,
  isOffIndustrySecEntity,
  isSecEntityMatchingBrand,
  parseSecFormDXml,
} from '../server/connectors/sec-edgar.ts';
import { recalculateBrandOpportunity } from '../server/lib/scoring.ts';
import {
  extractBrandFromNewsHeadline,
  parseEwgBrandFromHit,
  parseFaireOrKickstarterHit,
  parseGoogleNewsRssItems,
} from '../server/connectors/emerging-sources.ts';
import { DEFAULT_DEV_SECRET_KEY, validateProductionConfig } from '../server/config.ts';
import { handleApiRequest } from '../server/routes/api.ts';
import {
  buildAisaDataForSeoRequest,
  extractReviewsFromAisaPayload,
  reconcileReservedBudget,
  reserveBudget,
  validateAmazonProductCandidate,
} from '../server/connectors/dataforseo.ts';
import {
  parseCpscRecallRecords,
  parseHiringIntentHit,
  parseMetaAdLibrarySearchHits,
  parseMetaAdLibrarySignals,
  parseTradeShowOrNewReleaseHit,
} from '../server/connectors/high-intent-sources.ts';
import {
  aggregateCountryBrandRankings,
  extractCleanPodBrandName,
  upsertBrandMarketRanking,
} from '../server/connectors/country-pod-rankings.ts';
import { extractJsonLdProducts, extractNativeStoreCurrency, isPromoOrNonCoreSkuTitle } from '../server/connectors/shopify-probe.ts';
import { EUROPEAN_MARKET_CODES, getAllCountryMarkets, getCountryMarket } from '../server/lib/country-markets.ts';
import { buildOpportunitiesFilter } from '../server/services/export.ts';
import { approveAndDispatchMessage, classifyInboundReply } from '../server/services/mail.ts';
import { recomputeConnectorAttributionStats } from '../server/services/pipeline.ts';
import { processDueFollowups } from '../server/services/radar.ts';
import { buildOpportunitiesExportBuffer, sanitizeSpreadsheetValue } from '../server/services/export.ts';
import * as XLSX from 'xlsx';

test('1. ICP Giant Parent Gate intercepts stealth & mega FMCG brands while passing real OEM targets', () => {
  assert.equal(detectGiantParent('Tide', 'tide.com').isGiant, true);
  assert.equal(detectGiantParent('9 Elements', '', 'The Procter & Gamble Company').isGiant, true);
  assert.equal(detectGiantParent('Seventh Generation', 'seventhgeneration.com').isGiant, true);
  assert.equal(detectGiantParent('Persil ProClean', 'persillaundry.com').isGiant, true);
  assert.equal(detectGiantParent('Kirkland Signature', '').isGiant, true);
  assert.equal(detectGiantParent('Fairy', '').isGiant, true);
  assert.equal(detectGiantParent('finish', '').isGiant, true);
  assert.equal(detectGiantParent('Finish Powerball', '').isGiant, true);
  assert.equal(detectGiantParent('Tesco', 'tesco.com').isGiant, true);
  assert.equal(detectGiantParent('Via Color', 'via.se').isGiant, true);
  assert.equal(detectGiantParent('Köp Via', '').isGiant, true);
  assert.equal(detectGiantParent('Neutral', '').isGiant, true);
  assert.equal(detectGiantParent('Herovia', '').isGiant, false, 'Herovia must not falsely match Unilever Via');

  assert.equal(detectIndustrialCleaningEntity('Noble Chemical', 'Noble Pot & Pan Detergent').isIndustrial, true);
  assert.equal(detectIndustrialCleaningEntity('Ron Distributors', 'EcoGreen Solid Mechanical Detergent').isIndustrial, true);
  assert.equal(detectIndustrialCleaningEntity('Dirty Labs', 'Bio Laundry Detergent').isIndustrial, false);

  for (const okBrand of [
    ['Dropps', 'dropps.com'],
    ['Clean People', 'getcleanpeople.com'],
    ['Laundry Sauce', 'laundrysauce.com'],
    ['Dirty Labs', 'dirtylabs.com'],
    ['Hotel Collection', 'hotelcollection.com'],
    ['Grab Green', 'grabgreenhome.com'],
  ]) {
    assert.equal(detectGiantParent(okBrand[0], okBrand[1]).isGiant, false, `${okBrand[0]} should NOT be excluded`);
    assert.equal(detectSelfManufacturer(okBrand[0], okBrand[1]).isSelfMfg, false, `${okBrand[0]} should NOT be self-mfg`);
  }

  // Self-manufacturing brands & contract manufacturer competitors must be blocked
  assert.equal(detectSelfManufacturer('Earth Friendly Products', 'ecos.com').isSelfMfg, true);
  assert.equal(detectSelfManufacturer('AlEn USA', 'alenusa.com').isSelfMfg, true);
  assert.equal(detectSelfManufacturer('CarrollCLEAN, LLC', 'carrollclean.com').isSelfMfg, true);
  assert.equal(
    detectSelfManufacturer(
      'Acme Home',
      'acmehome.com',
      'We own and operate 3 zero-waste manufacturing facilities in Illinois and California.',
    ).isSelfMfg,
    true,
  );
  // Asset-light D2C brands mentioning third-party testing, partner manufacturers, or fulfillment facilities must NOT be falsely blocked
  assert.equal(
    detectSelfManufacturer(
      'BrightPods',
      'brightpods.com',
      'Tested in third-party testing facilities and produced with our manufacturing partners.',
    ).isSelfMfg,
    false,
  );
  assert.equal(
    detectSelfManufacturer(
      "Molly's Suds",
      'mollyssuds.com',
      'For any delays once the package has left our facility, contact support.',
    ).isSelfMfg,
    false,
  );
  // Hidden self-manufacturing disclosed on /pages/faq (Earth Breeze style) MUST be intercepted
  assert.equal(
    detectSelfManufacturer(
      'FactoryBrandD2C',
      'factorybrand.com',
      'Our sheets are now proudly Made in the USA at our own facility in Harrodsburg, Kentucky.',
    ).isSelfMfg,
    true,
  );
  assert.equal(detectSelfManufacturer('Sunburst Chemicals, Inc.', '').isSelfMfg, true);
  assert.equal(detectSelfManufacturer('Fox Manufacturing, Inc.', '').isSelfMfg, true);
  assert.equal(detectSelfManufacturer('Frosch', 'frosch.de').isSelfMfg, true);
  assert.equal(detectSelfManufacturer('Sonett', 'sonett.eu').isSelfMfg, true);
  assert.equal(
    detectSelfManufacturer('HausClean', 'hausclean.de', 'Alle unsere Waschmittel werden in unserem eigenen Werk hergestellt.').isSelfMfg,
    true,
  );
  assert.equal(
    detectSelfManufacturer('CleanFR', 'cleanfr.fr', 'Fabriqué dans notre propre usine en Normandie.').isSelfMfg,
    true,
  );
  assert.equal(
    detectSelfManufacturer('CleanTR', 'cleantr.com.tr', 'Tüm deterjanlarımızı kendi fabrikamızda üretiyoruz.').isSelfMfg,
    true,
  );
  assert.equal(
    detectSelfManufacturer('CleanJP', 'cleanjp.jp', '国内の自社工場で製造しています。').isSelfMfg,
    true,
  );
  assert.equal(detectGiantOwnershipDisclosure('CleanNordic is proud to be a Unilever brand since 2019.').isGiant, true);
  assert.equal(detectGiantOwnershipDisclosure('© 2026 Henkel AG & Co. KGaA').isGiant, true);
  assert.equal(detectGiantOwnershipDisclosure('Independent family startup working with partner factories.').isGiant, false);
  assert.notEqual(
    assessLocalBrandOrigin({
      brandName: 'EuroClean',
      targetCountry: 'TR',
      domain: 'euroclean.de',
      channelSources: ['LOCAL_RETAIL'],
    }),
    'VERIFIED_LOCAL',
    'Foreign ccTLD (.de) listed on TR retail must not be labeled VERIFIED_LOCAL for TR',
  );

  // Wholesale / Grocery Private Label buyers classify cleanly into B_DISTRIBUTOR while heavy industrial chemicals are blocked above
  assert.equal(detectWholesaleBuyerEntity('Publix Super Markets').buyerKind, 'RETAIL_CHAIN');
  assert.equal(detectWholesaleBuyerEntity('HEB Grocery Company, LP').buyerKind, 'RETAIL_CHAIN');
  assert.equal(detectWholesaleBuyerEntity('Dirty Labs').isBuyer, false);

  // Government & Institutional PO aggregator ranks clean detergent/pod distributors while ignoring logistics forwarders
  const govAgg = aggregateGovContractBuyers([
    {
      awardId: 'SPE30024FHCQU',
      internalId: 'CONT_1',
      recipientName: 'VALIANT INTEGRATED SERVICES LLC',
      awardAmount: 97433,
      description: '4563191382!DETERGENT, LAUNDRY, PODS,',
    },
    {
      awardId: '47QSWA24F1',
      internalId: 'CONT_2',
      recipientName: 'VALIANT INTEGRATED SERVICES LLC',
      awardAmount: 39605,
      description: 'DETERGENT, LAUNDRY, PODS',
    },
    {
      awardId: '47QSCC25F',
      internalId: 'CONT_3',
      recipientName: 'Maersk Logistics Freight Services',
      awardAmount: 150000,
      description: 'LAUNDRY DETERGENT FREIGHT',
    },
  ]);
  assert.equal(govAgg.length, 1);
  assert.equal(govAgg[0].poCount, 2);
  assert.equal(govAgg[0].totalAwardUsd, 137038);
  assert.ok(govAgg[0].categories.includes('LAUNDRY_PODS'));
});

test('2. Shipper classifier, pack unit pricing, category & review defect clustering', () => {
  assert.equal(classifyShipperType('Ningbo Sunrise Imp. & Exp. Trading Co., Ltd.'), 'TRADING_CO');
  assert.equal(classifyShipperType('LANCCO (Foshan) Biotechnology Co., Ltd.'), 'FACTORY');
  assert.equal(classifyShipperType('Maersk Logistics Freight Services'), 'LOGISTICS');

  const pack = parsePackCountAndUnitPrice('4-in-1 Laundry Pods 42 ct Resealable Pouch', 29.4);
  assert.equal(pack.packCount, 42);
  assert.equal(pack.pricePerUnit, 0.7);

  assert.deepEqual(detectCategoriesFromText('Plant-Based Dishwasher Pods & Laundry Sheets'), [
    'DISHWASHER_TABLETS',
    'LAUNDRY_SHEETS',
  ]);

  const adj = detectAdjacentHomeScentSignal('Luxury Hotel Reed Diffuser and Room Spray', 48);
  assert.equal(adj.matched, true);
  assert.equal(adj.segmentHint, 'LUXURY_SCENT_CROSSOVER');

  const clusters = clusterReviewDefects([
    { rating: 1, text: 'Pods did not dissolve in cold water and left slimy gunk on shirts.' },
    { rating: 2, text: 'Plastic residue stuck to clothes after cold wash cycle.' },
    { rating: 1, text: 'Undissolved blob in cold water.' },
    { rating: 2, text: 'Bag arrived with pods burst and leaking liquid everywhere.' },
    { rating: 5, text: 'Smells amazing and cleans well!' },
  ]);
  assert.equal(clusters[0].signalType, 'DISSOLUTION_FAILURE');
  assert.equal(clusters[0].count, 3);
  assert.equal(clusters[1].signalType, 'LEAKAGE');
});

test('2c. Emerging source parsers: EWG Verified, Faire/Kickstarter & Cleaning News RSS noise filtering', () => {
  assert.deepEqual(
    parseEwgBrandFromHit({
      title: "EWG's Guide to Healthy Cleaning | Truly Free Home Cleaner Ratings",
      url: 'https://www.ewg.org/cleaners/brand/19239-TrulyFreeHome/',
      content: 'Laundry detergent ratings',
    }),
    { brandName: 'Truly Free Home' },
  );
  assert.deepEqual(
    parseEwgBrandFromHit({
      title: 'Green Llama | EWG Verified Laundry Detergent',
      url: 'https://greenllamaclean.com/products/ewg-max-strength-fragrance-free-laundry-detergent',
      content: 'EWG VERIFIED PVA-free laundry detergent pods & sheets',
    }),
    { brandName: 'Green Llama', directDomain: 'greenllamaclean.com' },
  );
  assert.equal(
    parseEwgBrandFromHit({
      title: 'Least-Chemical Laundry Detergent: EWG-Rated Pods (2026)',
      url: 'https://www.nontoxicfinder.com/articles/non-toxic-laundry-pods-ewg',
      content: 'EWG VERIFIED comparison review',
    }),
    null,
  );

  assert.deepEqual(
    parseFaireOrKickstarterHit({
      title: 'Loaded Laundry wholesale products',
      url: 'https://www.faire.com/brand/b_wczpzsqdjy',
      content: 'Laundry detergent pods',
    }),
    { brandName: 'Loaded Laundry', platform: 'FAIRE', canonicalUrl: 'https://www.faire.com/brand/b_wczpzsqdjy' },
  );
  assert.equal(
    parseFaireOrKickstarterHit({
      title: 'Laundry Sheets wholesale products',
      url: 'https://www.faire.com/brand/b_2scpzrw68s',
      content: 'Laundry Sheets Scent Booster',
    }),
    null,
  );
  assert.deepEqual(
    parseFaireOrKickstarterHit({
      title: 'Spot Detergent: Eco-Friendly Laundry Detergent Sheets by Reid Edgar — Kickstarter',
      url: 'https://www.kickstarter.com/projects/spotdetergent/affordable-laundry-detergent-sheets-made-for-everyone/description?ref=discovery',
      content: 'Dissolvable laundry detergent sheets',
    }),
    {
      brandName: 'Spot Detergent',
      platform: 'KICKSTARTER',
      canonicalUrl: 'https://www.kickstarter.com/projects/spotdetergent/affordable-laundry-detergent-sheets-made-for-everyone',
    },
  );
  assert.equal(
    parseFaireOrKickstarterHit({
      title: 'LISSOME R1: Portable Dishwasher',
      url: 'https://www.kickstarter.com/projects/lissome-r1/lissome-r1-mini-but-powerful-portable-dishwasher',
      content: 'Countertop appliance machine',
    }),
    null,
  );

  const rssXml = `<rss><channel>
    <item><title><![CDATA[LUCENT GLOBE EXPANDS LAUNDRY SHEETS COLLECTION - The National Law Review]]></title><link>https://news.example.com/lucent</link><pubDate>Thu, 19 Nov 2026 08:00:00 GMT</pubDate><source>National Law Review</source></item>
    <item><title>Medicaid Work Requirement Raises Concerns For Home Care Workers - Home Health Care News</title><link>https://news.example.com/medicaid</link><pubDate>Wed, 18 Nov 2026 10:00:00 GMT</pubDate></item>
    <item><title>all® free clear Launches Sustainable Laundry Detergent Innovation - Henkel</title><link>https://news.example.com/henkel</link><pubDate>Wed, 18 Nov 2026 09:00:00 GMT</pubDate></item>
  </channel></rss>`;
  const items = parseGoogleNewsRssItems(rssXml);
  assert.equal(items.length, 3);
  assert.deepEqual(extractBrandFromNewsHeadline(items[0].title), {
    brandName: 'Lucent Globe',
    cleanHeadline: 'LUCENT GLOBE EXPANDS LAUNDRY SHEETS COLLECTION',
  });
  assert.equal(extractBrandFromNewsHeadline(items[1].title), null);
  assert.equal(extractBrandFromNewsHeadline(items[2].title), null);
  assert.equal(extractBrandFromNewsHeadline('Air France launches signature home fragrance spray - AirlineWeekly'), null);
  assert.equal(extractBrandFromNewsHeadline('Courteney Cox unveils refillable cleaning spray at Ulta - People'), null);
});

test('2b. SEC Form D parser, SPV exclusion, Name-to-Email permutator, Catch-All safety & Off-Site extractor', async () => {
  const sampleXml = `<?xml version="1.0"?>
  <edgarSubmission>
    <primaryIssuer>
      <cik>0002063786</cik>
      <entityName>Dropps, PBC</entityName>
      <issuerAddress>
        <street1>1090 FARGO AVENUE</street1>
        <city>ELK GROVE VILLAGE</city>
        <stateOrCountry>IL</stateOrCountry>
        <zipCode>60007</zipCode>
      </issuerAddress>
      <issuerPhoneNumber>708-372-5458</issuerPhoneNumber>
      <jurisdictionOfInc>DELAWARE</jurisdictionOfInc>
      <entityType>Corporation</entityType>
    </primaryIssuer>
    <relatedPersonsList>
      <relatedPersonInfo>
        <relatedPersonName><firstName>Alastair</firstName><lastName>Dorward</lastName></relatedPersonName>
        <relatedPersonRelationshipList><relationship>Executive Officer</relationship></relatedPersonRelationshipList>
      </relatedPersonInfo>
      <relatedPersonInfo>
        <relatedPersonName><firstName>Andrew</firstName><lastName>Brickman</lastName></relatedPersonName>
        <relatedPersonRelationshipList><relationship>Director</relationship></relatedPersonRelationshipList>
      </relatedPersonInfo>
    </relatedPersonsList>
    <offeringData>
      <industryGroup><industryGroupType>Other</industryGroupType></industryGroup>
      <issuerSize><revenueRange>Decline to Disclose</revenueRange></issuerSize>
      <offeringSalesAmounts><totalOfferingAmount>3466422</totalOfferingAmount><totalAmountSold>3466422</totalAmountSold></offeringSalesAmounts>
      <signatureBlock>
        <signature>
          <nameOfSigner>Alastair Dorward</nameOfSigner>
          <signatureTitle>Chief Executive Officer</signatureTitle>
          <signatureDate>2025-04-04</signatureDate>
        </signature>
      </signatureBlock>
    </offeringData>
  </edgarSubmission>`;

  const parsed = parseSecFormDXml(sampleXml, '0002063786', 'https://www.sec.gov/Archives/edgar/data/2063786/000206378625000001/primary_doc.xml');
  assert.ok(parsed);
  assert.equal(parsed.entityName, 'Dropps, PBC');
  assert.equal(parsed.hqAddress, '1090 FARGO AVENUE, ELK GROVE VILLAGE, IL, 60007');
  assert.equal(parsed.phone, '708-372-5458');
  assert.equal(parsed.totalAmountSold, 3466422);
  assert.equal(parsed.isInvestorVehicle, false);
  assert.equal(parsed.relatedPersons.length, 2);
  assert.match(parsed.relatedPersons[0].jobTitle, /Chief Executive Officer/);
  assert.equal(parsed.relatedPersons[0].seniorityRole, 'FOUNDER');

  // SPVs and mismatched entities must never masquerade as brand HQ
  assert.equal(isInvestorSpvEntity('2023 GREENWOOD & CAVALIER LAUNDRY SAUCE SPECIAL PURPOSE VEHICLE', 'Limited Partnership', 'Manufacturing'), true);
  assert.equal(isSecEntityMatchingBrand('Dropps, PBC', 'Dropps'), true);
  assert.equal(isSecEntityMatchingBrand('Dropbox, Inc.', 'Dropps'), false);
  assert.equal(isSecEntityMatchingBrand('Divine Fairy Godmother LLC', 'Fairy'), false);
  assert.equal(isSecEntityMatchingBrand('No Finish Line, LLC', 'finish'), false);

  // Permutator should produce ordered corporate guesses & block placeholder titles
  const perms = generateEmailPermutations('Alastair Dorward', 'www.dropps.com');
  assert.deepEqual(perms, [
    'alastair@dropps.com',
    'alastair.dorward@dropps.com',
    'a.dorward@dropps.com',
    'adorward@dropps.com',
    'alastaird@dropps.com',
    'dorward@dropps.com',
  ]);
  assert.deepEqual(generateEmailPermutations('Decision Maker', 'dropps.com'), []);

  // Catch-All safety guard: MUST halt on candidate #1 when domain returns CATCH_ALL (never burns remaining permutations)
  let catchAllProbes = 0;
  const catchAllRes = await inferVerifiedExecutiveEmail('Alastair Dorward', 'dropps.com', {
    hasMx: async () => true,
    probeEmail: async () => {
      catchAllProbes++;
      return 'CATCH_ALL';
    },
  });
  assert.equal(catchAllRes.status, 'CATCH_ALL');
  assert.equal(catchAllRes.email, null);
  assert.equal(catchAllProbes, 1, 'Permutator must stop on first CATCH_ALL response to preserve credits and deliverability');

  // Deliverable probe should stop immediately upon first DELIVERABLE hit
  let deliverableProbes = 0;
  const okRes = await inferVerifiedExecutiveEmail('Alastair Dorward', 'dropps.com', {
    hasMx: async () => true,
    probeEmail: async (candidate) => {
      deliverableProbes++;
      return candidate === 'a.dorward@dropps.com' ? 'DELIVERABLE' : 'INVALID';
    },
  });
  assert.equal(okRes.status, 'DELIVERABLE');
  assert.equal(okRes.email, 'a.dorward@dropps.com');
  assert.equal(deliverableProbes, 3);

  // Off-site PR/Social footprint extractor catches @domain emails + PR executive quotes & ignores CS emails
  const offSite = extractOffsiteEmailsAndNames(
    [
      {
        title: 'CleanWave Announces Series A Expansion - PR Newswire',
        url: 'https://www.prnewswire.com/news-releases/cleanwave',
        content: 'Reach wholesale at partners@cleanwavehome.com or support@cleanwavehome.com. Jane Doe, Co-Founder and CEO, led the launch.',
      },
    ],
    'cleanwavehome.com',
    isCustomerSupportEmail,
  );
  assert.equal(offSite.some((h) => h.email === 'partners@cleanwavehome.com'), true);
  assert.equal(offSite.some((h) => h.email === 'support@cleanwavehome.com'), false);
  assert.equal(offSite.some((h) => h.fullName === 'Jane Doe' && h.seniorityRole === 'FOUNDER'), true);

  // Website footer HTML LinkedIn extraction ignores share/generic templates
  const meta = extractHtmlMetadata(`
    <html><body><footer>
      <a href="https://linkedin.com/company/share?url=x">Share</a>
      <a href="https://www.linkedin.com/company/liveblueland/">LinkedIn</a>
      <a href="https://www.linkedin.com/in/john-mascari">Founder</a>
    </footer></body></html>
  `);
  assert.deepEqual(meta.linkedinCompanyUrls, ['https://www.linkedin.com/company/liveblueland']);
  assert.deepEqual(meta.linkedinPersonUrls, ['https://www.linkedin.com/in/john-mascari']);

  // A buyer requesting private label production is not a factory offering quotes.
  const rfq = 'We are seeking a private label manufacturer for laundry pods.';
  const supplierUrl = 'https://cleanwavehome.com/suppliers';
  assert.equal(detectSelfManufacturer('CleanWave', 'cleanwavehome.com', rfq).isSelfMfg, false);
  assert.equal(extractSourcingRequest(rfq, supplierUrl, 'cleanwavehome.com')?.signalType, 'SOURCING_REQUEST');
  assert.equal(extractSourcingRequest('We invite you to request a quote for our laundry pods.', supplierUrl, 'cleanwavehome.com'), null);

  // Brand search hint prefers consumer domain stem for holding entities and URL normalizer blocks /posts/
  assert.equal(deriveBrandSearchHint("Cot'n Wash, Inc.", 'dropps.com'), 'dropps');
  assert.equal(deriveBrandSearchHint("Molly's Suds LLC", 'mollyssuds.com'), "Molly's Suds");
  assert.equal(deriveBrandSearchHint('Tru Earth US', 'tru.earth'), 'Tru Earth');
  assert.equal(deriveBrandSearchHint('Friendly Organic LLC-BST Ltd.', 'friendlyorganic.com'), 'Friendly Organic');
  assert.deepEqual(normalizeLinkedinProfileUrl('https://uk.linkedin.com/in/alastairdorward?trk=1'), {
    kind: 'PERSON',
    url: 'https://www.linkedin.com/in/alastairdorward',
  });
  assert.equal(normalizeLinkedinProfileUrl('https://www.linkedin.com/in/en'), null);
  assert.equal(normalizeLinkedinProfileUrl('https://www.linkedin.com/posts/blueland_sustainability'), null);

  // LinkedIn person extractor guards against unrelated fuzzy hits, brand-as-person & common surnames
  assert.equal(
    extractPersonFromSearchHit(
      { title: 'Emily Agnew - Sustainably Sensitive | LinkedIn', url: 'https://www.linkedin.com/in/emilyagnew', content: 'The Wild Sensitives coaching' },
      'Sensitive Home',
      null,
    ),
    null,
  );
  assert.equal(
    extractPersonFromSearchHit(
      { title: 'Jake Allen Vicen - BDO Unibank | LinkedIn', url: 'https://ph.linkedin.com/in/jake', content: 'Banking Manila' },
      'LAUNDRY DETERGENT SHEETS PRO',
      'sudzclean.com',
    ),
    null,
  );
  assert.equal(
    extractPersonFromSearchHit(
      { title: 'Eric Dropps | LinkedIn', url: 'https://www.linkedin.com/in/dropps', content: 'Graphic Designer' },
      'dropps',
      'dropps.com',
    ),
    null,
  );
  assert.equal(
    extractPersonFromSearchHit(
      { title: 'Indigo Wild | LinkedIn', url: 'https://www.linkedin.com/in/indigo-wild-123', content: 'Indigo Wild wholesale' },
      'Indigo Wild',
      'indigowild.com',
    ),
    null,
  );
  const validLiPerson = extractPersonFromSearchHit(
    {
      title: 'Jillian Haddad - Owner | LinkedIn',
      url: 'https://www.linkedin.com/in/jillian-haddad',
      content: 'Owner at Butter Me Up Organics · Organic home & body essentials',
    },
    'Butter Me Up Organics',
    'buttermeuporganics.com',
  );
  assert.deepEqual(validLiPerson, { fullName: 'Jillian Haddad', jobTitle: 'Owner' });

  // Strict contact role & homonym precision guards (blocks devs, social media, doctors, unrelated namesake companies)
  assert.equal(mapTitleToSeniority(''), 'OTHER_IRRELEVANT');
  assert.equal(mapTitleToSeniority('Full Stack web developer'), 'OTHER_IRRELEVANT');
  assert.equal(mapTitleToSeniority('Social Media and Content Lead'), 'OTHER_IRRELEVANT');
  assert.equal(mapTitleToSeniority('Senior Director of Brand + Marketing'), 'OTHER_IRRELEVANT');
  assert.equal(mapTitleToSeniority('VP of Supply Chain & Operations'), 'OPS_SUPPLY_CHAIN');
  assert.equal(mapTitleToSeniority('Director of Packaging & Product Development'), 'PRODUCT_DEV');
  assert.equal(
    extractPersonFromSearchHit(
      { title: 'Abdullah Al Noman Turag - Full Stack web developer | LinkedIn', url: 'https://www.linkedin.com/in/abdullah-dev', content: 'Worked on Muse Apothecary Shopify theme' },
      'Muse Apothecary',
      'musebath.com',
    ),
    null,
  );
  assert.equal(
    extractPersonFromSearchHit(
      { title: 'George Girgis - Goodhands Family Medicine | LinkedIn', url: 'https://www.linkedin.com/in/george-girgis', content: 'Physician at Goodhands Family Medicine' },
      'GoodHands',
      'goodhandshomecarellc.com',
    ),
    null,
  );
  assert.equal(
    extractPersonFromSearchHit(
      { title: 'Michele Adams - Principal Engineer · Meliora Design | LinkedIn', url: 'https://www.linkedin.com/in/michele-adams', content: 'Meliora Design civil engineering' },
      'Meliora',
      'meliorameansbetter.com',
    ),
    null,
  );

  // Unified email ownership & role classifier
  assert.equal(classifyEmailAddress('recipient@giftnote.com', 'koala.eco').accepted, false);
  assert.equal(classifyEmailAddress('info@dirtylabs.com', 'dirtylabs.com').role, 'GENERIC_FALLBACK');
  assert.equal(classifyEmailAddress('vancouver@aspenclean.com', 'aspenclean.com').role, 'GENERIC_FALLBACK');
  assert.equal(classifyEmailAddress('laundryguru@mollyssuds.com', 'mollyssuds.com').role, 'GENERIC_FALLBACK');
  assert.equal(classifyEmailAddress('wholesale@dedcool.com', 'dedcool.com').role, 'WHOLESALE_CHANNEL');
  assert.equal(classifyEmailAddress('support@dropps.com', 'dropps.com').deliverability, 'CS_BLOCKED');

  // Clean brand names, market inference & expanded retail giant gates
  assert.equal(cleanDisplayBrandName('‡PurposeBuilt Brands', 'biokleenhome.com'), 'Biokleen');
  assert.equal(cleanDisplayBrandName("Cot'n Wash Inc.", 'dropps.com'), 'Dropps');
  assert.equal(cleanDisplayBrandName('Publix Super Markets, Inc.', 'publix.com'), 'Publix Super Markets');
  assert.equal(inferMarketCountry('sabco.com.au', 'AUD'), 'AU');
  assert.equal(inferMarketCountry('cleanery.co.nz', 'NZD'), 'NZ');
  assert.equal(inferMarketCountry('dropps.com', 'USD'), 'US');
  assert.equal(detectGiantParent('Marks & Spencer', 'marksandspencer.com').isGiant, true);

  // Robust JSON extraction (<think> + fences), anti-hallucination validator & OOO auto-reply filter
  assert.deepEqual(
    extractFirstJsonObject('<think>Let me craft {internal} JSON</think>\n```json\n{"subject":"Hi","body":"Test"}\n```'),
    { subject: 'Hi', body: 'Test' },
  );
  assert.equal(
    validateGeneratedPitch(
      { subject: 'Test', body: 'Hi team, we are FDA approved and USDA Organic certified for 20k pods.' },
      { activeCerts: ['ISO 22716 / GMPC'] },
    ).ok,
    false,
  );
  assert.equal(
    validateGeneratedPitch(
      { subject: '‡Bad Symbol', body: 'Hi team, normal body here with enough words to pass basic checks cleanly.' },
      { activeCerts: [] },
    ).ok,
    false,
  );
  assert.equal(
    classifyInboundReply('Automatic reply: Out of Office', 'Auto-Submitted: auto-replied\nI am currently out of the office until Monday.').isAutoReply,
    true,
  );

  // AIsa API (DataForSEO proxy) Bearer auth & ASIN review payload parsing
  const aisaReq = buildAisaDataForSeoRequest(
    { mode: 'AISA_BEARER', baseUrl: 'https://api.aisa.one/apis/v1/dataforseo', apiKey: 'aisa_test_key_123' },
    'merchant/amazon/products/live/advanced',
  );
  assert.equal(aisaReq.url, 'https://api.aisa.one/apis/v1/dataforseo/merchant/amazon/products/live/advanced');
  assert.equal(aisaReq.headers.Authorization, 'Bearer aisa_test_key_123');
  const extractedRevs = extractReviewsFromAisaPayload(
    {
      items: [
        {
          top_local_reviews: [
            { rating: { value: 1 }, title: 'Did not dissolve', review_text: 'Left slimy film in cold water cycle.' },
          ],
        },
      ],
    },
    'https://www.amazon.com/dp/B0TEST1234',
  );
  assert.equal(extractedRevs.length, 1);
  assert.match(extractedRevs[0].text, /cold water/i);

  // 4 New High-ROI Source Parsers: Meta Ad Library, Hiring Intent ATS, Trade Show / Amazon New Releases, CPSC Recall JSON
  const metaSig = parseMetaAdLibrarySignals('{"total_count":28,"ad_archive_id":"1234567890"}', 'https://www.facebook.com/ads/library/?q=Dropps');
  assert.equal(metaSig?.activeAdCount, 28);

  // Meta Ad Library strict grounding: reject generic FAQ homepage, wrong advertisers, and convert expired ?id= to live Page/Search URLs
  assert.equal(
    parseMetaAdLibrarySearchHits(
      [{ title: 'Ad Library', url: 'https://www.facebook.com/ads/library', content: 'What is the Meta Ad Library? What ads are in the Ad Library' }],
      'Cutie Pods',
      'cutiepods.com',
    ),
    null,
  );
  assert.equal(
    parseMetaAdLibrarySearchHits(
      [{ title: 'Ad Library - True Classic', url: 'https://www.facebook.com/ads/library/?id=1328101397738576', content: '2 ads use this creative' }],
      'Tru Earth',
      'tru.earth',
    ),
    null,
  );
  const verifiedMetaPage = parseMetaAdLibrarySearchHits(
    [{ title: 'Ad Library - Hotel Collection', url: 'https://www.facebook.com/ads/library/?view_all_page_id=103587581444428&active_status=all', content: '2 ads use this creative' }],
    'Hotel Collection',
    'hotelcollection.com',
  );
  assert.equal(verifiedMetaPage?.pageId, '103587581444428');
  assert.match(verifiedMetaPage?.sampleUrl || '', /view_all_page_id=103587581444428/);
  assert.equal(verifiedMetaPage?.activeAdCount, 2);

  const hiringHit = parseHiringIntentHit({
    title: 'Job Application for Supply Chain Manager at Dirty Labs',
    url: 'https://boards.greenhouse.io/dirtylabs/jobs/4412390?gh_src=abc',
    content: 'Lead contract manufacturing and laundry pod packaging operations.',
  });
  assert.equal(hiringHit?.companyName, 'Dirty Labs');
  assert.equal(hiringHit?.atsPlatform, 'GREENHOUSE');
  // Block interns, janitors, electronics robotics, and mismatched ATS company slugs when checking an existing brand
  assert.equal(
    parseHiringIntentHit(
      {
        title: 'Summer 2027: Supply Chain Intern',
        url: 'https://jobs.ashbyhq.com/amplify/143c8ccc-69ce-4141-bcfe-0bc553ea49b4',
        content: 'Branch Basics supply chain',
      },
      'Branch Basics',
    ),
    null,
  );
  assert.equal(
    parseHiringIntentHit({
      title: 'Mariana Minerals - Custodian/General Labor',
      url: 'https://jobs.ashbyhq.com/marianaminerals/a49c4b26',
      content: 'Cleaning and operations support',
    }),
    null,
  );
  assert.equal(
    parseHiringIntentHit({
      title: 'Senior Global Supply Manager - Electronics',
      url: 'https://jobs.ashbyhq.com/MaticRobots/cc8e9fa2',
      content: 'Robot hardware supply chain',
    }),
    null,
  );
  assert.equal(
    parseHiringIntentHit({
      title: 'Product Operations Manager @ Glimpse',
      url: 'https://jobs.ashbyhq.com/glimpse/123456',
      content: 'SEO and Google Trends SaaS analytics platform',
    }),
    null,
    'SaaS Product Operations Manager must never trigger physical supply-chain hiring intent',
  );
  assert.equal(detectGiantParent('Air Fresheners & Odor-Fighting Products', 'febreze.com').isGiant, true);
  assert.equal(detectGiantParent('Morrisons', 'morrisons-corporate.com').isGiant, true);
  assert.equal(
    parseHiringIntentHit({
      title: 'Supply Chain Manager at Procter & Gamble',
      url: 'https://www.linkedin.com/jobs/view/12345',
      content: 'P&G global supply chain',
    }),
    null,
  );

  const tradeHit = parseTradeShowOrNewReleaseHit({
    title: 'CleanCraft Home - PLMA Private Label Trade Show Exhibitor',
    url: 'https://plma.mapyourshow.com/exhibitor/cleancraft',
    content: 'Private label laundry detergent pods & dishwasher tablets',
  });
  assert.equal(tradeHit?.signalType, 'TRADE_SHOW_BUYER');
  assert.equal(tradeHit?.brandName, 'CleanCraft Home');

  const amzSurgeHit = parseTradeShowOrNewReleaseHit({
    title: 'Amazon.com: SudsBloom Laundry Detergent Sheets 60 Loads #1 New Release',
    url: 'https://www.amazon.com/SudsBloom-Laundry-Sheets/dp/B09XYZ1234',
    content: 'New Release plant-based laundry sheets',
  });
  assert.equal(amzSurgeHit?.signalType, 'AMAZON_NEW_RELEASE_SURGE');
  assert.equal(amzSurgeHit?.asin, 'B09XYZ1234');

  // Amazon product relevance & ISBN/book/container/competitor gate regressions
  assert.equal(
    validateAmazonProductCandidate({
      asin: '6258829333',
      title: 'The Confessions of Arsène Lupin - Leblanc, Maurice',
      expectedBrandName: 'Glimpse',
    }),
    null,
    'ISBN-10 book must never be ingested as an Amazon cleaning SKU',
  );
  assert.equal(
    validateAmazonProductCandidate({
      asin: 'B0DSKX9P7J',
      title: '2x50oz & 2x70oz Borosilicate Containers with Bamboo Lids, Stores laundry pods',
    }),
    null,
    'Storage jars/containers mentioning laundry pods must be rejected',
  );
  assert.equal(
    validateAmazonProductCandidate({
      asin: 'B0DSC7JW1V',
      title: 'Midea 8 Place Setting Countertop Dishwasher, 6 Wash Programs',
      expectedBrandName: "Cot'n Wash Inc.",
    }),
    null,
    'Dishwasher appliance must be rejected',
  );
  assert.equal(
    validateAmazonProductCandidate({
      asin: 'B07CVWG5L8',
      title: 'Finish Quantum Dishwasher Pods, Detergent Dish',
      expectedBrandName: 'Lavapod',
    }),
    null,
    'Competitor giant product must never attach to indie brand',
  );
  const validSheet = validateAmazonProductCandidate({
    asin: 'B07SPVZLVQ',
    title: 'Amazon.com: Tru Earth Laundry Detergent Sheets, Up to 64 Loads, Fresh Linen',
    expectedBrandName: 'Tru Earth US',
  });
  assert.equal(validSheet?.category, 'LAUNDRY_SHEETS');
  const validLiquid = validateAmazonProductCandidate({
    asin: 'B09B7YS1VK',
    title: 'Dirty Labs | Signature | Bio Laundry Detergent | 80 Loads (21.6 fl oz)',
    expectedBrandName: 'Dirty Labs',
  });
  assert.equal(validLiquid?.category, 'ADJACENT_HOME_CARE');

  // Trade show & container brand junk rejection
  assert.equal(
    parseTradeShowOrNewReleaseHit({
      title: 'U.S. Private Label Show - Chicago | PLMA',
      url: 'https://www.plma.com/events/plmas-2026-annual-private-label-trade-show',
      content: 'PLMA private label laundry detergent trade show',
    }),
    null,
  );
  assert.equal(
    parseTradeShowOrNewReleaseHit({
      title: '2x50oz & 2x70oz Borosilicate Containers with Bamboo Lids, Stores laundry pods',
      url: 'https://www.amazon.com/dp/B0DSKX9P7J',
      content: 'New Release laundry pods container',
    }),
    null,
  );

  const cpscLeads = parseCpscRecallRecords([
    {
      RecallID: 9910,
      RecallNumber: '26-142',
      RecallDate: '2026-08-14T00:00:00',
      Title: 'PureNest Recalls Laundry Detergent Pods Due to Failure to Meet Child-Resistant Packaging Requirements',
      Description: 'Laundry detergent pouches fail 16 CFR 1700 PPPA child-resistant closure test.',
      URL: 'https://www.cpsc.gov/Recalls/2026/PureNest-Laundry-Pods',
      Importers: [{ Name: 'PureNest Home LLC' }],
      Products: [{ Name: 'PureNest Laundry Pods 42ct', NumberOfUnits: 'About 48,000 pouches' }],
      Hazards: [{ Name: 'Risk of chemical burn or poisoning if ingested by young children.' }],
    },
    {
      RecallID: 9911,
      RecallNumber: '26-143',
      RecallDate: '2026-08-15T00:00:00',
      Title: 'Tide Recalls Laundry Pods Bags',
      Description: 'Defective zipper.',
      Manufacturers: [{ Name: 'Procter & Gamble' }],
    },
  ]);
  assert.equal(cpscLeads.length, 1);
  assert.equal(cpscLeads[0].brandName, 'PureNest Home LLC');
  assert.equal(cpscLeads[0].recallNumber, '26-142');
});

test('2d. Global 63-Country Top 10-50 Local Pod Ranking Engine, Multi-Language Gate, Regional Giants & Origin Verification', async () => {
  const markets = getAllCountryMarkets();
  assert.equal(markets.length, 63, 'Registry should cover all 63 target countries across 7 regions');
  assert.equal(EUROPEAN_MARKET_CODES.length, 44, 'Registry should cover all 44 European countries (including microstates, excluding Russia)');
  for (const m of markets) {
    assert.ok(m.code.length === 2 && m.dataForSeoLocationCode > 2000, `Valid location_code for ${m.code}`);
    assert.ok(m.podKeywords.length >= 1, `Localized pod keywords present for ${m.code}`);
    assert.ok(m.complianceAndClimateHook.length > 20, `Compliance/climate hook present for ${m.code}`);
  }
  assert.equal(getCountryMarket('DE')?.amazonDomain, 'amazon.de');
  assert.equal(getCountryMarket('BE')?.amazonDomain, 'amazon.com.be');
  assert.equal(getCountryMarket('KR')?.amazonDomain, null);
  assert.equal(getCountryMarket('EG')?.amazonDomain, 'amazon.eg');
  assert.equal(getCountryMarket('TR')?.amazonDomain, 'amazon.com.tr');
  assert.equal(getCountryMarket('DZ')?.region, 'NORTH_AFRICA');
  assert.equal(getCountryMarket('MA')?.region, 'NORTH_AFRICA');
  assert.equal(getCountryMarket('PH')?.region, 'SEA_MENA');
  assert.equal(getCountryMarket('CH')?.region, 'EUROPE_WEST_NORTH');
  assert.equal(getCountryMarket('CZ')?.region, 'EUROPE_SOUTH_EAST');
  assert.equal(getCountryMarket('UA')?.region, 'EUROPE_SOUTH_EAST');
  // Russia removed; European microstates included
  assert.equal(getCountryMarket('RU'), null, 'Russia should be excluded from target market registry');
  for (const micro of ['SM', 'MT', 'MC', 'VA', 'LI', 'AD']) {
    assert.ok(getCountryMarket(micro), `Microstate ${micro} should be included`);
  }

  // Multi-language laundry pod category detection
  assert.deepEqual(detectCategoriesFromText('Everdrop Waschkapseln Color 40 Stück'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('L’Arbre Vert Capsules Lessive Écologique'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('サラヤ ヤシノミ 洗濯洗剤 ジェルボール 詰替'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('블랑101 올인원 캡슐세제 30개입'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('Seepje Wascapsules Natuurlijk 30 stuks'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('Ludwik Ekologiczne Kapsułki do prania'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('Grumme Tvättkapslar Color 24 st'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('Viên giặt xả 3 trong 1 hương nước hoa'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('Bingo Pro Çamaşır Kapsülü 36 Yıkama'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('كبسولات غسيل الملابس المضادة للبقع'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('Jelen Prací kapsle na barevné prádlo 30 ks'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('Biobaza Mosókapszula Color 32 db'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('Klar Vaskekapsler Farget tøy 24 stk'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('Kiilto Pyykinpesukapselit 28 kpl'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('Eureca Κάψουλες πλυντηρίου ρούχων 30 τμχ'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('Synergetic Капсулы для стирки Color 30 шт'), ['LAUNDRY_PODS']);
  assert.deepEqual(detectCategoriesFromText('DeLaMark Капсули для прання кольорових речей'), ['LAUNDRY_PODS']);

  // Multi-language non-consumable rejection on Amazon (German storage box & Japanese storage case)
  assert.equal(
    validateAmazonProductCandidate({
      asin: 'B09ABC1234',
      title: 'Vorratsdose Aufbewahrungsbox für Waschkapseln mit Bambusdeckel',
    }),
    null,
    'German pod storage container must be rejected',
  );
  assert.equal(
    validateAmazonProductCandidate({
      asin: 'B09DEF5678',
      title: 'ジェルボール 収納ケース 詰め替えボトル 洗濯洗剤',
    }),
    null,
    'Japanese pod storage case must be rejected',
  );

  // Regional FMCG giants & mega-retail private labels blocked; local challengers pass
  assert.equal(detectGiantParent('Persil Discs', 'persil.de').isGiant, true);
  assert.equal(detectGiantParent('Denkmit', 'dm.de').isGiant, true);
  assert.equal(detectGiantParent('花王 アタック ジェルボール').isGiant, true);
  assert.equal(detectGiantParent('LG생활건강 피지 캡슐세제').isGiant, true);
  assert.equal(detectGiantParent('Woolworths', 'woolworths.com.au').isGiant, true);
  assert.equal(detectGiantParent('Everdrop', 'everdrop.de').isGiant, false);
  assert.equal(detectGiantParent('Klaeny', 'klaeny.de').isGiant, false);

  // Exact ISO-2 market country inference
  assert.equal(inferMarketCountry('everdrop.de', 'EUR'), 'DE');
  assert.equal(inferMarketCountry('smolproducts.com', 'GBP'), 'UK');
  assert.equal(inferMarketCountry('seepje.nl', 'EUR'), 'NL');
  assert.equal(inferMarketCountry('saraya.co.jp', 'JPY'), 'JP');
  assert.equal(inferMarketCountry('blanc101.co.kr', 'KRW'), 'KR');
  assert.equal(inferMarketCountry('cleanhome.com.eg', 'EGP'), 'EG');
  assert.equal(inferMarketCountry('lessive.dz', 'DZD'), 'DZ');
  assert.equal(inferMarketCountry('maisonpropre.ma', 'MAD'), 'MA');
  assert.equal(inferMarketCountry('bingotemizlik.com.tr', 'TRY'), 'TR');
  assert.equal(inferMarketCountry('ecopod.com.ph', 'PHP'), 'PH');
  assert.equal(inferMarketCountry('bioclean.be', 'EUR'), 'BE');
  assert.equal(inferMarketCountry('alpenwash.ch', 'CHF'), 'CH');
  assert.equal(inferMarketCountry('nordicpod.no', 'NOK'), 'NO');
  assert.equal(inferMarketCountry('jelen.cz', 'CZK'), 'CZ');
  assert.equal(inferMarketCountry('delamark.ua', 'UAH'), 'UA');
  assert.equal(inferMarketCountry('ecoclean.com.mt', 'EUR'), 'MT');
  assert.equal(inferMarketCountry('lessive.mc', 'EUR'), 'MC');
  assert.equal(inferMarketCountry('alpenpod.li', 'CHF'), 'LI');
  assert.equal(inferMarketCountry('lavabene.sm', 'EUR'), 'SM');
  assert.equal(inferMarketCountry('netandorra.ad', 'EUR'), 'AD');

  // Shopify visitor-IP FX currency protection
  assert.deepEqual(
    extractNativeStoreCurrency('<script>Shopify.currency = {"active":"JPY","rate":"161.53928"};</script>'),
    { currency: '', isFxConverted: true },
    'FX-converted visitor currency must not be mistaken for native store currency',
  );
  assert.deepEqual(
    extractNativeStoreCurrency('<script>Shopify.currency = {"active":"JPY","rate":"107.82"};</script><script type="application/ld+json">{"priceCurrency":"AUD"}</script>'),
    { currency: 'AUD', isFxConverted: false },
    'Should recover native AUD currency from JSON-LD when Shopify active currency is FX-converted',
  );
  assert.deepEqual(
    extractNativeStoreCurrency('<script>Shopify.currency = {"active":"JPY","rate":"1.0"};</script>'),
    { currency: 'JPY', isFxConverted: false },
    'True Japanese store with rate=1.0 should preserve JPY',
  );

  // Local origin verification distinguishes genuine local brands vs gibberish cross-border white labels
  assert.equal(
    assessLocalBrandOrigin({
      brandName: 'Everdrop',
      targetCountry: 'DE',
      domain: 'everdrop.de',
      storefrontVerified: true,
      inferredCountry: 'DE',
      channelSources: ['AMAZON', 'GOOGLE_SHOPPING'],
    }),
    'VERIFIED_LOCAL',
  );
  assert.equal(
    assessLocalBrandOrigin({
      brandName: 'XKYZPRQ',
      targetCountry: 'DE',
      domain: '',
      channelSources: ['AMAZON'],
    }),
    'CROSS_BORDER_WHITE_LABEL',
  );

  // Brand-level Top 10-50 aggregation on German market simulation
  assert.equal(extractCleanPodBrandName('', 'Everdrop Waschkapseln Color 40 Stück'), 'Everdrop');
  const simListings = [
    // Giants occupying top slots
    ...Array.from({ length: 4 }, (_, i) => ({
      channel: 'AMAZON' as const,
      countryCode: 'DE',
      brandRaw: 'Persil',
      title: `Persil 4in1 Discs Waschkapseln Pack ${i + 1}`,
      rank: i + 1,
      asin: `B09PERSIL${i}`,
      url: `https://www.amazon.de/dp/B09PERSIL${i}`,
      reviewCount: 4500,
      boughtPastMonth: 8000,
    })),
    {
      channel: 'AMAZON' as const,
      countryCode: 'DE',
      brandRaw: 'Ariel',
      title: 'Ariel All-in-1 Pods Waschkapseln 80 WL',
      rank: 5,
      asin: 'B09ARIEL01',
      url: 'https://www.amazon.de/dp/B09ARIEL01',
      reviewCount: 3800,
      boughtPastMonth: 6000,
    },
    {
      channel: 'GOOGLE_SHOPPING' as const,
      countryCode: 'DE',
      brandRaw: 'Denkmit',
      title: 'Denkmit 3in1 Waschkapseln Color',
      rank: 6,
      url: 'https://www.dm.de/denkmit-waschkapseln',
      reviewCount: 900,
    },
    // Non-consumable hardware noise (must be ignored completely)
    {
      channel: 'AMAZON' as const,
      countryCode: 'DE',
      brandRaw: 'BoxMaster',
      title: 'BoxMaster Aufbewahrungsbox für Waschkapseln',
      rank: 7,
      asin: 'B09BOX0001',
      url: 'https://www.amazon.de/dp/B09BOX0001',
      reviewCount: 500,
    },
    // Local German challengers
    {
      channel: 'AMAZON' as const,
      countryCode: 'DE',
      brandRaw: 'Everdrop',
      title: 'Everdrop Waschkapseln Color 36 Stück',
      rank: 12,
      asin: 'B09EVDRP01',
      url: 'https://www.amazon.de/dp/B09EVDRP01',
      reviewCount: 420,
      boughtPastMonth: 600,
    },
    {
      channel: 'GOOGLE_SHOPPING' as const,
      countryCode: 'DE',
      brandRaw: 'Everdrop',
      title: 'Everdrop Waschmittel Pods Vollwaschmittel',
      rank: 14,
      url: 'https://www.everdrop.de/products/waschkapseln',
      reviewCount: 210,
    },
    {
      channel: 'LOCAL_RETAIL' as const,
      countryCode: 'DE',
      brandRaw: '',
      title: 'Klaeny Waschkapseln Bio-Enzyme 30 Stück',
      rank: 18,
      url: 'https://www.mueller.de/klaeny-waschkapseln',
    },
  ];
  const agg = aggregateCountryBrandRankings('DE', simListings, { rankMin: 10, rankMax: 50, strictRawBand: false });
  assert.equal(agg.excludedGiants, 3, 'Persil, Ariel, Denkmit should be flagged as excluded giants');
  assert.equal(agg.allRanked.some((b) => b.brandName === 'BoxMaster'), false, 'Storage box must never enter brand rankings');
  assert.equal(agg.selectedChallengers.length, 2, 'Everdrop and Klaeny should be selected as local challengers');
  assert.equal(agg.selectedChallengers[0].brandName, 'Everdrop');
  assert.equal(agg.selectedChallengers[0].challengerRank, 1);
  assert.equal(agg.selectedChallengers[0].channelSources.length, 2);

  // Verify country filter SQL builder
  const filtered = buildOpportunitiesFilter('00000000-0000-0000-0000-000000000001', { country: 'DE' });
  assert.match(filtered.whereSql, /brand_market_rankings/);
  assert.equal(filtered.params.includes('DE'), true);

  // Verify brand_market_rankings persistence & active supported_markets scoring in PostgreSQL
  const pool = getPool();
  await ensureSchemaAndSeed(pool);
  const wsSlug = `test-global-ws-${Date.now()}`;
  const wsIns = await pool.query<{ id: string }>(
    `INSERT INTO workspaces (name, slug, supported_markets) VALUES ('Global Test WS', $1, ARRAY['US','DE']) RETURNING id`,
    [wsSlug],
  );
  const wsId = wsIns.rows[0].id;
  try {
    const deBrand = await upsertBrandEntity(pool, wsId, {
      canonicalName: 'Everdrop',
      domain: 'everdrop.de',
      website: 'https://everdrop.de',
      hqCountry: 'DE',
      icpSegment: 'A1_NATIVE',
      categories: ['LAUNDRY_PODS'],
      discoverySource: 'GLOBAL_COUNTRY_POD_RANKINGS',
    });
    await upsertBrandMarketRanking(pool, wsId, deBrand.id, agg.selectedChallengers[0], 'VERIFIED_LOCAL');
    await upsertSignal(pool, wsId, deBrand.id, {
      signalType: 'LOCAL_MARKET_TOP_50',
      trustTier: 'STRUCTURED_FACT',
      severityScore: 24,
      sampleSize: 2,
      headline: '🇩🇪 德国洗衣凝珠榜 #4（本土新锐第 1 · 本土品牌已核验）',
      summary: 'Amazon DE + Google Shopping DE 聚榜核验',
      sourceConnectorType: 'GLOBAL_COUNTRY_POD_RANKINGS',
      dedupKey: 'test-de-rank',
    });
    const deScore = await recalculateBrandOpportunity(pool, wsId, deBrand.id);
    assert.ok(deScore && deScore.icpFitScore >= 28, 'Activated DE Top-50 local brand should receive full ICP fit without market penalty');
    assert.equal(deScore.supplyOpennessScore, 0);
    assert.equal(deScore.timingSignalScore, 0);
    assert.equal(deScore.targetStatus, 'WATCHLIST');
  } finally {
    await pool.query('DELETE FROM workspaces WHERE id = $1', [wsId]);
  }
});

test('Discovery resumes beyond known candidates, retries failures and never merges conflicting domains', async () => {
  const pool = getPool();
  await ensureSchemaAndSeed(pool);
  const ws = (await pool.query("INSERT INTO workspaces (name, slug) VALUES ('Scan', gen_random_uuid()::text) RETURNING id")).rows[0].id;
  try {
    const add = (domain: string) => upsertBrandEntity(pool, ws, { canonicalName: 'River Bloom', domain, discoverySource: 'TEST' });
    const first = await add('riverbloom.com');
    const domains = ['riverbloom.com', 'riverbloom.co.uk'];
    let fail = true;
    const run = () => scanCandidates(pool, ws, 'TEST', domains, 1, [],
      key => ({ key, name: 'River Bloom' }), async domain => {
        if (fail && domain === domains[1]) throw new Error('temporary upstream failure');
        return add(domain);
      });
    assert.equal((await run()).failed, 1);
    fail = false;
    const resumed = await run();
    assert.equal(resumed.skipped, 1);
    assert.equal(resumed.createdIds.length, 1);
    assert.notEqual(resumed.createdIds[0], first.id);
    assert.equal((await run()).skipped, 2);
  } finally {
    await pool.query('DELETE FROM workspaces WHERE id = $1', [ws]);
    await closePool();
  }
});

test('3. PostgreSQL 16 v2 Pipeline: pg_trgm entity resolution, 4D scoring, Solution Card matching, pitch & suppression', async () => {
  const pool = getPool();
  const { workspaceId: defaultWs } = await ensureSchemaAndSeed(pool);

  // Create isolated test workspace so we never pollute LANCCO workspace
  const testSlug = `test-ws-${Date.now()}`;
  const wsIns = await pool.query<{ id: string }>(
    `INSERT INTO workspaces (name, slug) VALUES ('Test Factory WS', $1) RETURNING id`,
    [testSlug],
  );
  const wsId = wsIns.rows[0].id;

  try {
    // Seed factory profile & solution cards in test workspace
    await pool.query(
      `INSERT INTO factory_profiles (workspace_id, factory_name, website, certifications)
       VALUES ($1, 'Test Pod Plant', 'https://example-plant.com', '[{"name":"ISO 22716","expires_at":"2029-12-31","verified":true}]'::jsonb)`,
      [wsId],
    );
    await pool.query(
      `INSERT INTO factory_solution_cards (workspace_id, code, title, english_pitch_hook, target_categories, target_signal_types, target_icp_segments, moq_quantity)
       SELECT $1, code, title, english_pitch_hook, target_categories, target_signal_types, target_icp_segments, moq_quantity
       FROM factory_solution_cards WHERE workspace_id = $2`,
      [wsId, defaultWs],
    );
    await pool.query(
      `INSERT INTO source_connectors (workspace_id, connector_type, display_name, layer, cost_tier)
       SELECT $1, connector_type, display_name, layer, cost_tier
       FROM source_connectors WHERE workspace_id = $2`,
      [wsId, defaultWs],
    );

    // Step A: Upsert brand from Shopify Probe
    const brand = await upsertBrandEntity(pool, wsId, {
      canonicalName: 'CleanWave Home',
      domain: 'cleanwavehome.com',
      website: 'https://cleanwavehome.com',
      linkedinUrl: 'https://www.linkedin.com/company/cleanwave-home',
      icpSegment: 'A1_NATIVE',
      estimatedMonthlyUnits: 6500,
      storefrontPlatform: 'SHOPIFY',
      categories: ['LAUNDRY_PODS'],
      discoverySource: 'SHOPIFY_STOREFRONT_PROBE',
    });

    const skuId = await upsertSku(pool, wsId, brand.id, {
      channel: 'SHOPIFY',
      externalSkuId: 'cw-42',
      category: 'LAUNDRY_PODS',
      title: 'Cold Water Laundry Pods 42 ct',
      packCount: 42,
      priceUsd: 26,
      pricePerUnit: 0.619,
    });

    // Step B: Add 90-day Amazon dissolution pain signal
    await upsertSignal(pool, wsId, brand.id, {
      skuId,
      signalType: 'DISSOLUTION_FAILURE',
      trustTier: 'AGGREGATED_SIGNAL',
      severityScore: 24,
      sampleSize: 48,
      headline: '近 48 条评价中 14 条反馈冷水不溶与胶膜残留',
      summary: '买家原话集中反馈冬季冷水洗涤后残留胶皮',
      verbatimQuotes: [{ quote: 'Left slimy film on dark jeans in cold wash.' }],
      sourceConnectorType: 'DATAFORSEO_AMAZON',
      dedupKey: 'test-dissolution',
    });

    // Step C: Ingest Customs BOL CSV where consignee is "CleanWave Home LLC" and shipper is a Trading Co.
    const csvText = [
      'consignee,shipper,hs_code,product_desc,teu,arrival_date',
      '"CleanWave Home LLC","Ningbo Bright Imp. & Exp. Trading Co., Ltd.","3402.50","Laundry detergent pods packed for retail",3,2026-10-15',
      '"Tide Procter & Gamble Distributing","P&G Global Plant","3402.50","Tide Pods",12,2026-10-18',
    ].join('\n');
    const parsedRows = parseCustomsSpreadsheet(Buffer.from(csvText, 'utf8'));
    assert.equal(parsedRows.length, 2);

    const bolRes = await ingestCustomsRows(pool, wsId, parsedRows, { resolveDomains: false });
    assert.equal(bolRes.matchedBrands, 1, 'pg_trgm should match CleanWave Home LLC -> CleanWave Home');
    assert.equal(bolRes.excludedGiants, 1, 'Tide Procter & Gamble should be excluded at BOL ingestion');
    const replay = await ingestCustomsRows(pool, wsId, [parsedRows[0], parsedRows[0]], { resolveDomains: false });
    assert.equal(replay.insertedShipments, 0);
    assert.equal(replay.existingShipments, 2);
    const bol = (await pool.query(
      "SELECT sample_size, headline FROM commercial_signals WHERE brand_id = $1 AND signal_type = 'TRADING_CO_IMPORTER'", [brand.id],
    )).rows[0];
    assert.equal(bol.sample_size, 1);
    assert.match(bol.headline, /1 票 \/ 3\.0 TEU/);

    // Step D: Contacts (one CS_BLOCKED support@, one DELIVERABLE VP Operations)
    await upsertContact(pool, wsId, brand.id, {
      fullName: 'Customer Support',
      seniorityRole: 'GENERIC_FALLBACK',
      email: 'support@cleanwavehome.com',
      deliverability: 'CS_BLOCKED',
      sourceProvider: 'STOREFRONT_PAGE',
    });
    const execContactId = await upsertContact(pool, wsId, brand.id, {
      fullName: 'Maya Lin',
      tenureStatus: 'ACTIVE_CONFIRMED',
      jobTitle: 'VP of Supply Chain',
      seniorityRole: 'OPS_SUPPLY_CHAIN',
      email: 'maya@cleanwavehome.com',
      deliverability: 'DELIVERABLE',
      linkedinUrl: 'https://www.linkedin.com/in/maya-lin-ops',
      sourceProvider: 'APOLLO_API',
    });
    // Verify two named SEC officers without email/LinkedIn do NOT collide, and later merge cleanly when email is inferred
    const secOff1 = await upsertContact(pool, wsId, brand.id, {
      fullName: 'Alastair Dorward',
      jobTitle: 'Chief Executive Officer (SEC Form D)',
      seniorityRole: 'FOUNDER',
      email: '',
      deliverability: 'UNCHECKED',
      linkedinUrl: '',
      sourceProvider: 'SEC_EDGAR_FORM_D',
    });
    const secOff2 = await upsertContact(pool, wsId, brand.id, {
      fullName: 'Andrew Brickman',
      jobTitle: 'Director (SEC Form D)',
      seniorityRole: 'OPS_SUPPLY_CHAIN',
      email: '',
      deliverability: 'UNCHECKED',
      linkedinUrl: '',
      sourceProvider: 'SEC_EDGAR_FORM_D',
    });
    assert.notEqual(secOff1, secOff2, 'Distinct SEC officers without emails must preserve separate rows');
    const secOff1Upgraded = await upsertContact(pool, wsId, brand.id, {
      fullName: 'Alastair Dorward',
      jobTitle: 'Chief Executive Officer',
      seniorityRole: 'FOUNDER',
      email: 'alastair@cleanwavehome.com',
      deliverability: 'DELIVERABLE',
      linkedinUrl: '',
      sourceProvider: 'EMAIL_PERMUTATOR_MV',
    });
    assert.equal(secOff1Upgraded, secOff1, 'Upgrading SEC officer with verified email should update row in place');

    // Step E: Recalculate 4D Score & verify Solution Card matching
    const score = await recalculateBrandOpportunity(pool, wsId, brand.id);
    assert.ok(score, 'Opportunity score should be produced');
    assert.equal(score.icpFitScore, 28);
    assert.equal(score.supplyOpennessScore, 25, 'Trading Co BOL should yield full 25 supply openness points');
    assert.ok(score.timingSignalScore >= 24);
    assert.equal(score.reachabilityScore, 20);
    assert.ok(score.totalScore >= 90);
    assert.equal(score.targetStatus, 'READY_FOR_BATTLE');
    assert.equal(score.matchedSolutionCode, 'SOL_COLD_MULTICHAMBER');

    const oppRow = (await pool.query<{ id: string }>('SELECT id FROM opportunities WHERE workspace_id = $1 AND brand_id = $2', [wsId, brand.id])).rows[0];
    const pitch = await generateOpportunityPitch(pool, wsId, oppRow.id);
    assert.ok(pitch && pitch.validationPassed);
    assert.match(pitch.body, /cold washes|dissolution|4-chamber/i);
    assert.ok(pitch.linkedinNote.length <= 290);

    // Step F: Re-check eligibility even for a saved draft with a DELIVERABLE email
    const emailMsg = (
      await pool.query<{ id: string }>("SELECT id FROM outreach_messages WHERE opportunity_id = $1 AND channel = 'EMAIL'", [oppRow.id])
    ).rows[0];

    await pool.query("UPDATE commercial_signals SET headline = '修订后的产品反馈' WHERE sku_id = $1", [skuId]);
    await assert.rejects(approveAndDispatchMessage(pool, wsId, emailMsg.id, 'Tester', { mode: 'COPY_MARK_SENT' }), /证据已失效/);
    await generateOpportunityPitch(pool, wsId, oppRow.id);
    assert.equal((await pool.query('SELECT id FROM drafts_needing_review WHERE workspace_id = $1', [wsId])).rowCount, 0);

    await pool.query("UPDATE contacts SET tenure_status = 'LIKELY_DEPARTED' WHERE id = $1", [execContactId]);
    assert.equal(await generateOpportunityPitch(pool, wsId, oppRow.id, { contactId: execContactId }), null);
    await assert.rejects(approveAndDispatchMessage(pool, wsId, emailMsg.id, 'Tester', { mode: 'COPY_MARK_SENT' }), /重新选择/);
    await pool.query("UPDATE contacts SET tenure_status = 'ACTIVE_CONFIRMED' WHERE id = $1", [execContactId]);
    await pool.query(
      `INSERT INTO suppression_list (workspace_id, email_or_domain, reason) VALUES ($1, 'maya@cleanwavehome.com', 'Test Opt-Out')`,
      [wsId],
    );
    await assert.rejects(
      () => approveAndDispatchMessage(pool, wsId, emailMsg.id, 'Tester', { contactId: execContactId, mode: 'COPY_MARK_SENT' }),
      /禁联名单/,
    );

    // Remove suppression and test COPY_MARK_SENT + Attribution Recomputation
    await pool.query('DELETE FROM suppression_list WHERE workspace_id = $1', [wsId]);
    await assert.rejects(approveAndDispatchMessage(pool, wsId, emailMsg.id, 'Tester', {
      contactId: execContactId, mode: 'SMTP',
    }), /绑定并验证/);
    const sent = await approveAndDispatchMessage(pool, wsId, emailMsg.id, 'Tester', {
      contactId: execContactId,
      mode: 'COPY_MARK_SENT',
    });
    assert.equal(sent.status, 'SENT');
    const copied = await approveAndDispatchMessage(pool, wsId, emailMsg.id, 'Tester', { mode: 'COPY_ONLY' });
    assert.equal(copied.status, 'SENT');
    await assert.rejects(approveAndDispatchMessage(pool, wsId, emailMsg.id, 'Tester', { mode: 'COPY_MARK_SENT' }), /重复发送/);

    await recomputeConnectorAttributionStats(pool, wsId);
    const attrRes = (
      await pool.query<{ stats: { emails_sent: number; qualified_opps: number } }>(
        "SELECT stats FROM source_connectors WHERE workspace_id = $1 AND connector_type = 'SHOPIFY_STOREFRONT_PROBE'",
        [wsId],
      )
    ).rows[0];
    assert.equal(attrRes.stats.emails_sent, 1);
    assert.equal(attrRes.stats.qualified_opps, 1);

    // Step G: Verify HTTP API router works end-to-end with auth cookie
    const server = http.createServer(async (req, res) => {
      await handleApiRequest(pool, wsId, req, res);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const health = await fetch(`http://127.0.0.1:${port}/api/v2/health`);
      assert.equal(health.status, 200);

      // Verify workspace API requires auth
      const unauth = await fetch(`http://127.0.0.1:${port}/api/v2/opportunities`);
      assert.equal(unauth.status, 401);

      // Login using created user
      await pool.query(
        `INSERT INTO users (workspace_id, username, display_name, password_hash, role)
         VALUES ($1, 'testowner', 'Test Owner', 'scrypt:00:00', 'OWNER')`,
        [wsId],
      );
      const uRow = (await pool.query<{ id: string }>('SELECT id FROM users WHERE workspace_id = $1', [wsId])).rows[0];
      const sessionRes = await pool.query(
        `INSERT INTO user_sessions (token_hash, user_id, workspace_id, expires_at)
         VALUES (encode(digest('test-token-123', 'sha256'), 'hex'), $1, $2, NOW() + INTERVAL '1 day')`,
        [uRow.id, wsId],
      );
      assert.ok(sessionRes);

      const oppListRes = await fetch(`http://127.0.0.1:${port}/api/v2/opportunities?status=ALL`, {
        headers: { Cookie: 'botein_v2_session=test-token-123' },
      });
      assert.equal(oppListRes.status, 200);
      const oppData = (await oppListRes.json()) as { items: Array<{ brand_name: string }> };
      assert.equal(oppData.items.length, 1);
      assert.equal(oppData.items[0].brand_name, 'CleanWave Home');

      const analyticsRes = await fetch(`http://127.0.0.1:${port}/api/v2/analytics`, {
        headers: { Cookie: 'botein_v2_session=test-token-123' },
      });
      assert.equal(analyticsRes.status, 200);
      const anaData = (await analyticsRes.json()) as { funnel: { contacted: number; excluded_giants: number } };
      assert.equal(anaData.funnel.contacted, 1);
      assert.equal(anaData.funnel.excluded_giants, 0);

      // Verify full XLSX & CSV export routes + formula injection protection
      assert.equal(sanitizeSpreadsheetValue('=cmd|"/C calc"!A0'), '\'=cmd|"/C calc"!A0');
      const xlsxRes = await fetch(`http://127.0.0.1:${port}/api/v2/opportunities/export?format=xlsx&status=ALL`, {
        headers: { Cookie: 'botein_v2_session=test-token-123' },
      });
      assert.equal(xlsxRes.status, 200);
      assert.match(xlsxRes.headers.get('content-disposition') || '', /\.xlsx"/);
      const xlsxBuf = Buffer.from(await xlsxRes.arrayBuffer());
      const wb = XLSX.read(xlsxBuf, { type: 'buffer' });
      assert.deepEqual(wb.SheetNames, ['潜在客户总表', '决策人与寄样明细', '出处证据与原文']);
      const mainRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets['潜在客户总表']);
      assert.equal(mainRows.length, 1);
      assert.equal(mainRows[0]['品牌与公司名称'], 'CleanWave Home');
      assert.equal(mainRows[0]['公司LinkedIn主页'], 'https://www.linkedin.com/company/cleanwave-home');
      assert.match(String(mainRows[0]['推荐切入品类']), /洗衣凝珠/);
      assert.ok(String(mainRows[0]['全部有效决策人汇总'] || '').includes('maya@cleanwavehome.com'));
      assert.ok(String(mainRows[0]['开发信建议标题'] || '').length > 3);

      const csvRes = await fetch(`http://127.0.0.1:${port}/api/v2/opportunities/export?format=csv&status=ALL`, {
        headers: { Cookie: 'botein_v2_session=test-token-123' },
      });
      assert.equal(csvRes.status, 200);
      const csvRaw = Buffer.from(await csvRes.arrayBuffer());
      assert.deepEqual([...csvRaw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'CSV should carry UTF-8 BOM bytes for clean Chinese headers in Excel');
      const csvStr = csvRaw.subarray(3).toString('utf8');
      assert.match(csvStr, /CleanWave Home/);
      assert.match(csvStr, /maya@cleanwavehome\.com/);
      assert.ok(Boolean(buildOpportunitiesExportBuffer([], 'csv').filename));

      // Step H: Verify Brand Merge transaction works with colliding SKUs & contacts (no PG UPDATE ON CONFLICT syntax error)
      const dupBrand = await upsertBrandEntity(pool, wsId, {
        canonicalName: 'CleanWave Duplicate Alias LLC',
        domain: 'cleanwave-dup.example.com',
        icpSegment: 'A1_NATIVE',
        discoverySource: 'EPA_USDA_REGISTRY',
      });
      await upsertSku(pool, wsId, dupBrand.id, {
        channel: 'SHOPIFY',
        externalSkuId: 'cw-42', // intentional collision with primary brand SKU
        category: 'LAUNDRY_PODS',
        title: 'Cold Water Laundry Pods 42 ct',
      });
      const dupContact = await upsertContact(pool, wsId, dupBrand.id, {
        fullName: 'Maya Lin',
        jobTitle: 'VP of Supply Chain',
        seniorityRole: 'OPS_SUPPLY_CHAIN',
        email: 'maya@cleanwavehome.com', // intentional collision with primary brand contact
        deliverability: 'DELIVERABLE',
        sourceProvider: 'MANUAL_ENTRY',
      });
      await pool.query('UPDATE brands SET normalized_domain = NULL WHERE id = $1', [brand.id]);
      await pool.query(
        `INSERT INTO brand_market_rankings (workspace_id, brand_id, country_code, raw_rank, challenger_rank)
         VALUES ($1,$2,'US',30,4), ($1,$3,'US',15,2), ($1,$3,'CA',20,3)`, [wsId, brand.id, dupBrand.id],
      );
      const history = (await pool.query(
        `WITH old AS (INSERT INTO opportunities (workspace_id,brand_id,status) VALUES ($1,$2,'QUOTATION') RETURNING id)
         INSERT INTO outreach_messages (workspace_id,opportunity_id,contact_id,status,body,sent_at,reply_snippet)
         SELECT $1,id,$3,'REPLIED','old',NOW() - INTERVAL '1 week','quote' FROM old RETURNING id`,
        [wsId, dupBrand.id, dupContact],
      )).rows[0];
      const mergeRes = await fetch(`http://127.0.0.1:${port}/api/v2/opportunities/${oppRow.id}/merge`, {
        method: 'POST',
        headers: { Cookie: 'botein_v2_session=test-token-123', 'Content-Type': 'application/json' },
        body: JSON.stringify({ source_brand_id: dupBrand.id }),
      });
      assert.equal(mergeRes.status, 200, 'Transactional brand merge with colliding SKUs/contacts must succeed');
      const merged = (await pool.query(
        `SELECT m.contact_id, m.opportunity_id, m.reply_snippet, o.status, b.normalized_domain,
                ARRAY(SELECT raw_rank FROM brand_market_rankings WHERE brand_id = b.id ORDER BY raw_rank) ranks
         FROM outreach_messages m JOIN opportunities o ON o.id = m.opportunity_id JOIN brands b ON b.id = o.brand_id
         WHERE m.id = $1`, [history.id],
      )).rows[0];
      assert.deepEqual(merged, { contact_id: execContactId, opportunity_id: oppRow.id, reply_snippet: 'quote',
        status: 'QUOTATION', normalized_domain: 'cleanwave-dup.example.com', ranks: [15, 20] });
      const secondary = (await pool.query(
        `SELECT stats FROM source_connectors WHERE workspace_id = $1 AND connector_type = 'EPA_USDA_REGISTRY'`, [wsId],
      )).rows[0].stats;
      assert.equal(secondary.emails_sent, 0);
      assert.equal(secondary.assisted_brands, 1);

      // Step I: Verify dedicated budget endpoint, MEMBER 403 guard & automated Step 2 follow-up transition
      const budgetRes = await fetch(`http://127.0.0.1:${port}/api/v2/workspace/budget`, {
        method: 'PATCH',
        headers: { Cookie: 'botein_v2_session=test-token-123', 'Content-Type': 'application/json' },
        body: JSON.stringify({ monthly_api_budget_usd: 180 }),
      });
      assert.equal(budgetRes.status, 200);

      await pool.query(
        `INSERT INTO users (workspace_id, username, display_name, password_hash, role)
         VALUES ($1, 'testmember', 'Test Member', 'scrypt:00:00', 'MEMBER')`,
        [wsId],
      );
      const mRow = (await pool.query<{ id: string }>("SELECT id FROM users WHERE workspace_id = $1 AND username = 'testmember'", [wsId])).rows[0];
      await pool.query(
        `INSERT INTO user_sessions (token_hash, user_id, workspace_id, expires_at)
         VALUES (encode(digest('member-token-456', 'sha256'), 'hex'), $1, $2, NOW() + INTERVAL '1 day')`,
        [mRow.id, wsId],
      );
      const memberBudgetRes = await fetch(`http://127.0.0.1:${port}/api/v2/workspace/budget`, {
        method: 'PATCH',
        headers: { Cookie: 'botein_v2_session=member-token-456', 'Content-Type': 'application/json' },
        body: JSON.stringify({ monthly_api_budget_usd: 999 }),
      });
      assert.equal(memberBudgetRes.status, 403, 'Non-OWNER members must not modify workspace API budget');

      // Force opportunity followup timestamp into past and verify radar follow-up processor generates Step 2 draft
      await pool.query("UPDATE opportunities SET status = 'SENT', next_followup_at = NOW() - INTERVAL '1 hour' WHERE id = $1", [oppRow.id]);
      const transitioned = await processDueFollowups(pool);
      assert.ok(transitioned >= 1);
      const step2Row = (
        await pool.query<{ id: string; step_number: number }>(
          "SELECT id, step_number FROM outreach_messages WHERE opportunity_id = $1 AND channel = 'EMAIL' AND step_number = 2",
          [oppRow.id],
        )
      ).rows[0];
      assert.equal(step2Row?.step_number, 2, 'Overdue SENT opportunity should auto-generate Step 2 follow-up draft');

      const recordReply = (sentiment?: string) => fetch(`http://127.0.0.1:${port}/api/v2/opportunities/${oppRow.id}/stage`, {
        method: 'POST',
        headers: { Cookie: 'botein_v2_session=test-token-123', 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'REPLIED', reply_sentiment: sentiment }),
      });
      assert.equal((await recordReply()).status, 200);
      const readReply = async () => (await pool.query(
        'SELECT status, reply_sentiment, reply_snippet, replied_at FROM outreach_messages WHERE id = $1', [emailMsg.id],
      )).rows[0];
      const originalReply = await readReply();
      assert.equal(originalReply.status, 'REPLIED');
      assert.equal(originalReply.reply_sentiment, 'NEUTRAL');
      await pool.query("UPDATE opportunities SET status = 'MEETING' WHERE id = $1", [oppRow.id]);
      assert.equal((await recordReply('POSITIVE')).status, 200);
      assert.deepEqual(await readReply(), { ...originalReply, reply_sentiment: 'POSITIVE' });
      await pool.query("UPDATE opportunities SET status = 'FOLLOW_UP_DUE' WHERE id = $1", [oppRow.id]);
      await approveAndDispatchMessage(pool, wsId, step2Row.id, 'Tester', { mode: 'COPY_MARK_SENT', contactId: execContactId });
      const due = await pool.query("UPDATE opportunities SET next_followup_at = NOW() WHERE id = $1 AND status = 'SENT'", [oppRow.id]);
      assert.equal(due.rowCount, 1);
      await processDueFollowups(pool);
      const last = (await pool.query(
        "SELECT id FROM outreach_messages WHERE opportunity_id = $1 AND channel = 'EMAIL' AND step_number = 3", [oppRow.id],
      )).rows[0];
      await approveAndDispatchMessage(pool, wsId, last.id, 'Tester', { mode: 'COPY_MARK_SENT', contactId: execContactId });
      assert.equal((await pool.query('SELECT next_followup_at FROM opportunities WHERE id = $1', [oppRow.id])).rows[0].next_followup_at, null);

      // Step J: Verify atomic budget reservation prevents concurrent overspend & reconciles refunds accurately
      await pool.query('UPDATE workspaces SET monthly_api_budget_usd = 0.05, spent_this_month_usd = 0 WHERE id = $1', [wsId]);
      const [r1, r2] = await Promise.all([
        reserveBudget(pool, wsId, 'DATAFORSEO_AMAZON', 0.04),
        reserveBudget(pool, wsId, 'DATAFORSEO_AMAZON', 0.04),
      ]);
      assert.equal(Number(r1) + Number(r2), 1, 'Atomic reserveBudget must allow only one concurrent 0.04 reservation under 0.05 cap');
      await reconcileReservedBudget(pool, wsId, 'DATAFORSEO_AMAZON', 0.04, 0.02);
      const afterReconcile = Number(
        (await pool.query<{ spent_this_month_usd: string }>('SELECT spent_this_month_usd FROM workspaces WHERE id = $1', [wsId])).rows[0]
          .spent_this_month_usd,
      );
      assert.equal(afterReconcile, 0.02);
    } finally {
      server.close();
    }
  } finally {
    await pool.query('DELETE FROM workspaces WHERE id = $1', [wsId]);
    await closePool();
  }
});

test('CloakBrowser L2 renderer: SSRF guard, WAF/SPA detector, single-concurrency queue & cache', async () => {
  // 1. WAF / 403 / Thin SPA shell detection
  assert.equal(detectBlockedOrThinHtml(403, '<html>Forbidden</html>').reason, 'HTTP_BLOCKED');
  assert.equal(
    detectBlockedOrThinHtml(200, '<html><head><title>Just a moment...</title></head><body>cf-browser-verification</body></html>').reason,
    'WAF_CHALLENGE',
  );
  assert.equal(
    detectBlockedOrThinHtml(
      200,
      `<html><body><div id="__next"></div><script type="module">${'x'.repeat(1500)}</script></body></html>`,
    ).reason,
    'THIN_SPA_SHELL',
  );
  assert.equal(
    detectBlockedOrThinHtml(
      200,
      `<html><head><title>CleanPods</title></head><body><h1>Plant-Based Laundry Pods</h1><p>${'Real storefront content '.repeat(30)}</p></body></html>`,
    ).shouldFallback,
    false,
  );

  // 2. SSRF guard must reject private/loopback/internal URLs before invoking renderer
  clearBrowserRenderCache();
  let active = 0;
  let maxConcurrent = 0;
  let calls = 0;
  setBrowserRendererForTest(async (url) => {
    calls++;
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    await new Promise((r) => setTimeout(r, 25));
    active--;
    return {
      status: 200,
      finalUrl: url,
      title: 'Rendered',
      html: '<html><body>Rendered OK</body></html>',
      text: 'Rendered OK',
    };
  });

  try {
    assert.equal(await safeBrowserRender('http://127.0.0.1/admin'), null);
    assert.equal(await safeBrowserRender('http://169.254.169.254/latest/meta-data/'), null);
    assert.equal(await safeBrowserRender('http://db.internal/status'), null);
    assert.equal(calls, 0, 'SSRF blocked URLs must never reach browser renderer');

    // 3. Single-concurrency FIFO queue + TTL cache
    const [rA, rB] = await Promise.all([
      safeBrowserRender('https://cleanbrand.example.com/a'),
      safeBrowserRender('https://cleanbrand.example.com/b'),
    ]);
    assert.equal(rA?.status, 200);
    assert.equal(rB?.status, 200);
    assert.equal(maxConcurrent, 1, 'Browser render queue must enforce strict 1-session concurrency');
    assert.equal(calls, 2);

    const rACached = await safeBrowserRender('https://cleanbrand.example.com/a');
    assert.equal(rACached?.fromCache, true);
    assert.equal(calls, 2, 'Cached URL should not trigger duplicate browser launch');
  } finally {
    setBrowserRendererForTest(null);
    clearBrowserRenderCache();
  }
});

test('CloakBrowser Phase 1 & 2 parsers: JSON-LD SKUs, live Meta Ad Library counts & ImportYeti suppliers', () => {
  // 1. JSON-LD Product hydration (including @graph & OutOfStock detection)
  const skus = extractJsonLdProducts(
    [
      {
        '@context': 'https://schema.org',
        '@graph': [
          {
            '@type': 'Product',
            name: 'Bio Cold-Water Laundry Pods 60 ct',
            sku: 'POD-60',
            url: 'https://cleanlab.com/products/bio-laundry-pods',
            offers: {
              '@type': 'Offer',
              price: '24.99',
              availability: 'https://schema.org/OutOfStock',
            },
          },
        ],
      },
    ],
    'https://cleanlab.com',
  );
  assert.equal(skus.length, 1);
  assert.equal(skus[0].title, 'Bio Cold-Water Laundry Pods 60 ct');
  assert.equal(skus[0].variants?.[0]?.price, '24.99');
  assert.equal(skus[0].variants?.[0]?.available, false);

  // 2. Live rendered Meta Ad Library count (comma-formatted) + page_id
  const metaLive = parseMetaAdLibrarySignals(
    'Showing ~1,240 results in United States. {"page_id":"109876543210","ad_archive_id":"9988776655"}',
    'https://www.facebook.com/ads/library/?q=Dropps',
  );
  assert.ok(metaLive);
  assert.equal(metaLive.activeAdCount, 1240);
  assert.equal(metaLive.pageId, '109876543210');

  // 3. Rendered ImportYeti company profile supplier table extraction + logistics filtering
  const iyHtml = `
    <div class="suppliers">
      <a href="/supplier/ningbo-sunrise-trading">Ningbo Sunrise Imp. &amp; Exp. Trading Co., Ltd.</a>
      <span>China</span><span>24 sea shipments</span><span>Last shipment 09/15/2026</span>
      <a href="/supplier/foshan-clean-biotech">Foshan Clean Biotechnology Co., Ltd.</a>
      <span>China</span><span>12 shipments</span><span>2026-08-01</span>
      <a href="/supplier/maersk-logistics">Maersk Logistics Freight Services</a>
      <span>China</span><span>80 shipments</span>
    </div>
  `;
  const iyText = 'Total 36 sea shipments · HS 3402.90 Laundry Detergent Pods';
  const parsedIy = parseImportYetiCompanyPage(iyHtml, iyText);
  assert.equal(parsedIy.totalShipments, 36);
  assert.ok(parsedIy.hsCodes.includes('3402.90'));
  assert.equal(parsedIy.suppliers.length, 2, 'Pure logistics forwarders must be excluded from supplier list');
  assert.equal(parsedIy.suppliers[0].supplierName, 'Ningbo Sunrise Imp. & Exp. Trading Co., Ltd.');
  assert.equal(parsedIy.suppliers[0].country, 'CN');
  assert.equal(parsedIy.suppliers[0].shipments, 24);
  assert.equal(classifyShipperType(parsedIy.suppliers[0].supplierName), 'TRADING_CO');
  assert.equal(parsedIy.suppliers[1].supplierName, 'Foshan Clean Biotechnology Co., Ltd.');
  assert.equal(classifyShipperType(parsedIy.suppliers[1].supplierName), 'FACTORY');
});

test('Official Website Verification Gate blocks wrong-industry, wrong-country, parked & mismatched domains', () => {
  // 1. Rejects foreign ccTLD mismatch (Brazilian printing site for Swedish laundry brand)
  const brMismatch = evaluateWebsiteContentMatch({
    brandName: 'Via Color',
    candidateDomain: 'viacolor.com.br',
    finalUrl: 'https://viacolor.com.br/',
    status: 200,
    html: '<html><head><title>Via Color Gráfica & Impressão</title></head><body>Via Color comunicação visual e impressão digital em São Paulo.</body></html>',
    text: 'Via Color comunicação visual e impressão digital em São Paulo.',
    expectedCountryCode: 'SE',
  });
  assert.equal(brMismatch.verified, false);
  assert.match(brMismatch.reason, /COUNTRY_MISMATCH/);

  // 2. Rejects same-country homonym with zero cleaning/home-care industry relevance
  const offIndustry = evaluateWebsiteContentMatch({
    brandName: 'BrightPods',
    candidateDomain: 'brightpods.com',
    finalUrl: 'https://brightpods.com/',
    status: 200,
    html: '<html><head><title>BrightPods Podcast Studio</title></head><body>Book our audio podcast studio for creators and agencies in Austin.</body></html>',
    text: 'Book our audio podcast studio for creators and agencies in Austin.',
    expectedCountryCode: 'US',
  });
  assert.equal(offIndustry.verified, false);
  assert.equal(offIndustry.reason, 'NO_INDUSTRY_RELEVANCE');

  // 3. Rejects parked/for-sale domain
  const parked = evaluateWebsiteContentMatch({
    brandName: 'CleanWave',
    candidateDomain: 'cleanwave.com',
    finalUrl: 'https://cleanwave.com/',
    status: 200,
    html: '<html><head><title>cleanwave.com is for sale | HugeDomains</title></head><body>This domain is for sale. Buy this domain today for laundry or cleaning brands.</body></html>',
    text: 'This domain is for sale. Buy this domain today for laundry or cleaning brands.',
    expectedCountryCode: 'US',
  });
  assert.equal(parked.verified, false);
  assert.equal(parked.reason, 'PARKED_OR_PLACEHOLDER');

  // 4. Rejects unrelated site mentioning laundry once without matching brand identity
  const brandMismatch = evaluateWebsiteContentMatch({
    brandName: 'Kapsa',
    candidateDomain: 'randomcleanblog.com',
    finalUrl: 'https://randomcleanblog.com/',
    status: 200,
    html: '<html><head><title>Best Laundry Detergent Pods Guide</title></head><body>Reviews of eco laundry detergent pods and stain removers.</body></html>',
    text: 'Reviews of eco laundry detergent pods and stain removers.',
    expectedCountryCode: 'SG',
  });
  assert.equal(brandMismatch.verified, false);
  assert.equal(brandMismatch.reason, 'BRAND_MISMATCH');

  // 5. Approves genuine verified brand storefront (multilingual Swedish/English cleaning brand)
  const validSe = evaluateWebsiteContentMatch({
    brandName: 'Grumme',
    candidateDomain: 'grumme.se',
    finalUrl: 'https://www.grumme.se/',
    status: 200,
    html: '<html><head><title>Grumme | Miljövänligt tvättmedel och såpa</title></head><body>Grumme erbjuder växtbaserat tvättmedel, tvättkapslar och rengöring för hemmet.</body></html>',
    text: 'Grumme erbjuder växtbaserat tvättmedel, tvättkapslar och rengöring för hemmet.',
    expectedCountryCode: 'SE',
  });
  assert.equal(validSe.verified, true);
  assert.equal(validSe.finalDomain, 'grumme.se');
});

test('Zero-cost contact enrichment: Cloudflare email decode, Impressum/Legal extractor, UK Companies House & Domain Pattern Learner', async () => {
  // 1. Cloudflare XOR email decoding (`sarah@cleanhome.de` with key 0x2a)
  const encodeCf = (email: string, key = 0x2a) =>
    key.toString(16).padStart(2, '0') +
    [...email].map((ch) => (ch.charCodeAt(0) ^ key).toString(16).padStart(2, '0')).join('');
  const cfHex = encodeCf('sarah.weber@cleanhome.de');
  assert.equal(decodeCloudflareEmail(cfHex), 'sarah.weber@cleanhome.de');

  // 2. German Impressum statutory director, Cloudflare-protected email & business phone extraction
  const impressumHtml = `
    <html><body>
      <h1>Impressum</h1>
      <p>CleanHome GmbH · Geschäftsführer: Sarah Weber</p>
      <p>Telefon: +49 30 55512340</p>
      <p>E-Mail: <a data-cfemail="${cfHex}" href="/cdn-cgi/l/email-protection">[email protected]</a></p>
      <p>Alternative: lukas [at] cleanhome [dot] de</p>
    </body></html>
  `;
  const impressumText =
    'Impressum CleanHome GmbH Geschäftsführer: Sarah Weber Telefon: +49 30 55512340 Alternative: lukas [at] cleanhome [dot] de';
  const parsedLegal = parseLegalAndTeamContacts(impressumHtml, impressumText, 'cleanhome.de', 'https://cleanhome.de/impressum');
  assert.equal(parsedLegal.phones[0], '+49 30 55512340');
  const sarah = parsedLegal.contacts.find((c) => c.fullName === 'Sarah Weber');
  assert.ok(sarah, 'Statutory Geschäftsführer Sarah Weber must be extracted');
  assert.equal(sarah?.email, 'sarah.weber@cleanhome.de');
  assert.ok(parsedLegal.contacts.some((c) => c.email === 'lukas@cleanhome.de'));

  // 3. UK Companies House company search + active officers parser (skips dissolved & resigned/secretaries)
  const chSearchHtml = `
    <a href="/company/09876543">SMOL PRODUCTS LTD</a>
    <span>Dissolved on 12 Jan 2021</span>
    <a href="/company/11223344">SMOL LIMITED</a>
    <span>Active - Incorporated on 1 March 2018 - 12 High Street, London, SW1A 1AA</span>
  `;
  const chHit = parseUkCompaniesHouseSearchHtml(chSearchHtml, 'Smol');
  assert.equal(chHit?.companyNumber, '11223344');
  assert.match(chHit?.address || '', /SW1A 1AA/);

  const chOfficersHtml = `
    <div class="appointment-1">
      <a href="/officers/abc">CAUDWELL, Paula</a>
      <dd id="officer-role-1">Director</dd>
      <span class="status-tag">Active</span>
    </div>
    <div class="appointment-2">
      <a href="/officers/def">OLD, Former</a>
      <dd id="officer-role-2">Director</dd>
      <span class="status-tag">Resigned</span>
    </div>
    <div class="appointment-3">
      <a href="/officers/ghi">CORP, Sec</a>
      <dd id="officer-role-3">Secretary</dd>
    </div>
  `;
  const chOfficers = parseUkCompaniesHouseOfficersHtml(chOfficersHtml);
  assert.equal(chOfficers.length, 1);
  assert.equal(chOfficers[0].fullName, 'Paula Caudwell');

  // 4. Domain email pattern learner prioritizes exact company naming convention on 1st probe
  const learned = learnDomainEmailPattern(
    [
      { fullName: 'Sarah Weber', email: 'sarah.weber@cleanhome.de' },
      { fullName: 'Support Team', email: 'support@cleanhome.de' },
    ],
    'cleanhome.de',
  );
  assert.equal(learned, 'first.last');
  assert.equal(formatEmailForPattern('Lukas Meyer', 'cleanhome.de', learned!), 'lukas.meyer@cleanhome.de');

  const perms = generateEmailPermutations('Lukas Meyer', 'cleanhome.de', learned);
  assert.equal(perms[0], 'lukas.meyer@cleanhome.de', 'Learned pattern must be probed first');

  const probedOrder: string[] = [];
  const inferred = await inferVerifiedExecutiveEmail('Lukas Meyer', 'cleanhome.de', {
    hasMx: async () => true,
    preferredPattern: learned,
    probeEmail: async (cand) => {
      probedOrder.push(cand);
      return cand === 'lukas.meyer@cleanhome.de' ? 'DELIVERABLE' : 'INVALID';
    },
  });
  assert.equal(inferred.status, 'DELIVERABLE');
  assert.equal(inferred.attempts, 1, 'With learned pattern, verification should succeed in 1 single probe');
  assert.deepEqual(probedOrder, ['lukas.meyer@cleanhome.de']);

  // 5. Direct SMTP RCPT TO response classifier, phone classifier & executive tenure evaluator
  assert.equal(classifySmtpRcptResponse(250, '2.1.5 OK'), 'ACCEPT');
  assert.equal(classifySmtpRcptResponse(550, '5.1.1 The email account does not exist'), 'USER_UNKNOWN');
  assert.equal(classifySmtpRcptResponse(550, '5.7.1 Service unavailable; client host blocked using Spamhaus'), 'POLICY_OR_TEMP');
  assert.equal(classifySmtpRcptResponse(450, '4.2.1 Greylisted, try again later'), 'POLICY_OR_TEMP');

  assert.equal(classifyBusinessPhone('1-800-414-1210').kind, 'TOLL_FREE_CS');
  assert.equal(classifyBusinessPhone('1300 363 992').kind, 'TOLL_FREE_CS');
  assert.equal(classifyBusinessPhone('+49 30 55512340').kind, 'LOCAL_DIRECT');
  assert.equal(classifyBusinessPhone('814-935-2224').kind, 'LOCAL_DIRECT');

  assert.equal(
    evaluateExecutiveTenureFromHits('Maya Lin', 'CleanWave', 'cleanwave.com', [
      { title: 'Maya Lin - VP of Supply Chain at CleanWave | LinkedIn', url: 'https://linkedin.com/in/mayalin', content: 'VP Supply Chain at CleanWave Home.' },
    ]).status,
    'ACTIVE_CONFIRMED',
  );
  assert.equal(
    evaluateExecutiveTenureFromHits('John Doe', 'CleanWave', 'cleanwave.com', [
      { title: 'John Doe - Former COO at CleanWave | LinkedIn', url: 'https://linkedin.com/in/johndoe', content: 'Previously COO at CleanWave (2019 - 2022).' },
    ]).status,
    'LIKELY_DEPARTED',
  );
});

test('21. Precision Overhaul & Plan B guards: placeholder/generic emails, SEC homonyms, LinkedIn off-industry, BounceBan & signal hygiene', async () => {
  // 1. Placeholder emails & unknown single-word emails must NEVER masquerade as decision makers
  assert.equal(classifyEmailAddress('first@dirtylabs.com', 'dirtylabs.com').accepted, false);
  assert.equal(classifyEmailAddress('first.last@dirtylabs.com', 'dirtylabs.com').accepted, false);
  assert.equal(classifyEmailAddress('john.doe@dirtylabs.com', 'dirtylabs.com').accepted, false);
  assert.deepEqual(generateEmailPermutations('Jerry Pardo', 'gmail.com'), [], 'Free webmail domains must never be permuted');

  for (const genericMail of [
    'mail@drtalbots.com',
    'family@trulyfreehome.com',
    'calgary@aspenclean.com',
    'news@aspenclean.com',
    'smiles@oxyfresh.com',
    'socialfeedback@sprouts.com',
    'thegoat@indigowild.com',
    'laundryguru@mollyssuds.com',
    'brad@banish.com.au',
  ]) {
    const dom = genericMail.split('@')[1];
    const cls = classifyEmailAddress(genericMail, dom);
    assert.equal(cls.role, 'GENERIC_FALLBACK', `${genericMail} must downgrade to GENERIC_FALLBACK, got ${cls.role}`);
  }
  // Structured two-part real personal corporate email still qualifies
  assert.equal(classifyEmailAddress('cameron.alward@dizolve.com', 'dizolve.com').role, 'OPS_SUPPLY_CHAIN');

  // 2. SEC Form D homonym & off-industry hard blocking
  assert.equal(isSecEntityMatchingBrand('Safi Analytics PBC', 'Safi'), false);
  assert.equal(isSecEntityMatchingBrand('Love Corn USA, Inc.', 'Love Brands'), false);
  assert.equal(isSecEntityMatchingBrand('Reflection Games, Inc.', 'Reflection'), false);
  assert.equal(isSecEntityMatchingBrand('Neutral Space, Inc.', 'Neutral'), false);
  assert.equal(isSecEntityMatchingBrand('Divine Fairy Godmother LLC', 'Fairy'), false);
  assert.equal(isSecEntityMatchingBrand('No Finish Line, LLC', 'finish'), false);
  assert.equal(isSecEntityMatchingBrand('Smart Game Systems, Inc.', 'Smart Systems'), false);
  assert.equal(isOffIndustrySecEntity('Safi Analytics PBC', 'Technology'), true);
  assert.equal(isOffIndustrySecEntity('Home Love 3, LP', 'Real Estate'), true);
  // Real CPG brands still match
  assert.equal(isSecEntityMatchingBrand('Dropps, PBC', 'Dropps'), true);
  assert.equal(isSecEntityMatchingBrand('Homecourt, Inc.', 'Homecourt'), true);
  assert.equal(isSecEntityMatchingBrand('Go Grab Green LLC', 'Grab Green'), true);
  assert.equal(isSecEntityMatchingBrand("L'Avant Collective, Inc.", "L'AVANT Collective"), true);

  // 3. LinkedIn homonym, off-industry & departed guards
  assert.equal(
    extractPersonFromSearchHit(
      { title: 'Dinesh Mourya - Owner, Renax sports wear | LinkedIn', url: 'https://linkedin.com/in/dinesh-mourya', content: 'Owner at Renax sports wear' },
      'Renax',
      'renaxdeterjan.com',
    ),
    null,
  );
  assert.equal(
    extractPersonFromSearchHit(
      { title: 'Jenny Brugger - Founder & Owner · Team Love Home Care · CNA | LinkedIn', url: 'https://linkedin.com/in/jenny-brugger', content: 'Home healthcare services' },
      'Love Home',
      null,
    ),
    null,
  );
  assert.equal(
    extractPersonFromSearchHit(
      { title: 'Alex Smith - Former VP Operations at CleanPod | LinkedIn', url: 'https://linkedin.com/in/alex-smith', content: 'Former VP Operations at CleanPod' },
      'CleanPod',
      'cleanpod.com',
    ),
    null,
  );

  // 4. Multilingual garbage brand names, truncated giants & automotive chemical blocking
  assert.equal(isGarbageOrGenericBrandName('Viên giặt xả').isGarbage, true);
  assert.equal(isGarbageOrGenericBrandName('تسوق وكبسولات غسيل').isGarbage, true);
  assert.equal(isGarbageOrGenericBrandName('Buy Dish').isGarbage, true);
  assert.equal(isGarbageOrGenericBrandName('LAUNDRY DETERGENT SHEETS PRO').isGarbage, true);
  assert.equal(isGarbageOrGenericBrandName('The Laundry Pods').isGarbage, false);
  assert.equal(detectGiantParent('Love Home', '').isGiant, true);
  assert.equal(detectIndustrialCleaningEntity('Permatex', '').isIndustrial, true);
  assert.equal(extractCleanPodBrandName('', 'تسوق وكبسولات غسيل 50 قطعة'), '');
  assert.equal(extractCleanPodBrandName('', 'Viên giặt xả 3in1'), '');

  // 5. Promo/gift bundle stockout filter & single-review defect downgrade
  assert.equal(isPromoOrNonCoreSkuTitle('Back to School Reset: Easy Clean Bundle'), true);
  assert.equal(isPromoOrNonCoreSkuTitle('Buy 2 Get 3 Free - Laundry Detergent Sheets'), true);
  assert.equal(isPromoOrNonCoreSkuTitle('Free Gifts: Laundry Detergent Sheets'), true);
  assert.equal(isPromoOrNonCoreSkuTitle('Travel Size Premium In-Wash Scent Boosters'), true);
  assert.equal(isPromoOrNonCoreSkuTitle('Crystal Oud 20 Pack Laundry Pods'), false);

  const singleCluster = clusterReviewDefects([{ rating: 2, text: 'No scent at all after wash' }]);
  assert.equal(singleCluster.length, 1);
  assert.equal(singleCluster[0].severityScore, 10, 'Single review must not score as high-severity cluster');

  // 6. BounceBan Catch-All verdict parser
  assert.equal(parseBounceBanVerdict({ result: 'deliverable', score: 94, is_accept_all: true }).status, 'DELIVERABLE');
  assert.equal(parseBounceBanVerdict({ result: 'undeliverable', score: 0 }).status, 'INVALID');
  assert.equal(parseBounceBanVerdict({ result: 'risky', score: 86, is_accept_all: true }).status, 'DELIVERABLE');
  assert.equal(parseBounceBanVerdict({ result: 'risky', score: 55, is_accept_all: true }).status, 'CATCH_ALL');
  assert.equal(parseBounceBanVerdict({ result: 'unknown', score: 0 }).status, null);

  // 6b. AIsa Unified Gateway parsers (AIsa-first find_work_email, verify_email, trade.shipments.search)
  const aisaEmailHit = parseAisaFindWorkEmailResponse({
    status: 'found',
    result: {
      candidates: [
        { address: 'ian@laundrysauce.com', type: 'work', deliverability: 'valid', confidence: 0.96, is_catch_all: false },
      ],
    },
  });
  assert.equal(aisaEmailHit?.email, 'ian@laundrysauce.com');
  assert.equal(aisaEmailHit?.deliverability, 'DELIVERABLE');
  assert.equal(aisaEmailHit?.confidence, 96);
  assert.equal(parseAisaFindWorkEmailResponse({ status: 'not_found', result: null }), null);

  assert.equal(
    parseAisaVerifyEmailResponse({ status: 'found', result: { deliverability: 'valid', is_catch_all: false } }).status,
    'DELIVERABLE',
  );
  assert.equal(
    parseAisaVerifyEmailResponse({ status: 'found', result: { deliverability: 'invalid', mx_found: false } }).status,
    'INVALID',
  );
  assert.equal(
    parseAisaVerifyEmailResponse({ status: 'found', result: { deliverability: 'catch_all', is_catch_all: true } }).status,
    'CATCH_ALL',
  );
  assert.equal(parseAisaVerifyEmailResponse({ status: 'not_found', result: null }).status, null);

  const aisaBol = parseAisaTradeShipmentsResponse({
    data: [
      {
        bill_of_lading: 'MAEU123456',
        date: '2026-10-15',
        hs_codes: ['340250'],
        description: 'LAUNDRY DETERGENT PODS 60CT',
        importer: { name: 'EcoSuds Brands LLC', country: 'US' },
        exporter: { name: 'Ningbo Best Trading Co Ltd', country: 'CN' },
      },
    ],
  });
  assert.equal(aisaBol.length, 1);
  assert.equal(aisaBol[0].consignee, 'EcoSuds Brands LLC');
  assert.equal(aisaBol[0].shipperCountry, 'CN');
  assert.equal(aisaBol[0].hsCode, '340250');
  assert.equal(aisaBol[0].teu, null);

  const aisaTradeCos = parseAisaTradeCompaniesResponse({
    data: [
      {
        id: 'co_8f3k2m9x4p1q',
        name: 'CleanWave Importers LLC',
        country: 'US',
        website: 'https://www.cleanwaveimporters.com/about',
        shipments: 28,
        sample_product: 'LAUNDRY DETERGENT PODS',
      },
    ],
  });
  assert.equal(aisaTradeCos.length, 1);
  assert.equal(aisaTradeCos[0].id, 'co_8f3k2m9x4p1q');
  assert.equal(aisaTradeCos[0].website, 'cleanwaveimporters.com');

  const aisaTradeContacts = parseAisaTradeContactsResponse({
    query: { domain: 'cleanwaveimporters.com' },
    data: [
      {
        name: 'Sarah Chen',
        title: 'Director of Purchasing',
        department: 'purchasing',
        seniority: 'executive',
        email: 'sarah.chen@cleanwaveimporters.com',
        email_status: 'verified',
        linkedin_url: 'https://www.linkedin.com/in/sarah-chen-cleanwave',
      },
    ],
  });
  assert.equal(aisaTradeContacts.domain, 'cleanwaveimporters.com');
  assert.equal(aisaTradeContacts.contacts.length, 1);
  assert.equal(aisaTradeContacts.contacts[0].deliverability, 'DELIVERABLE');
  assert.equal(aisaTradeContacts.contacts[0].department, 'purchasing');

  // 7. Website content match disposition distinguishes HTTP 403 soft unreachable vs hard reject
  const v403 = evaluateWebsiteContentMatch({
    brandName: 'Meijer',
    candidateDomain: 'meijer.com',
    finalUrl: 'https://meijer.com',
    status: 403,
    html: '',
    text: '',
  });
  assert.equal(v403.verified, false);
  assert.equal(v403.disposition, 'SOFT_UNREACHABLE');

  // 8. Email format aggregator sites are skipped by off-site extractor
  const offsiteFromAgg = extractOffsiteEmailsAndNames(
    [{ title: 'Dirty Labs Email Format', url: 'https://rocketreach.co/dirty-labs-email-format_b123', content: 'Common format first@dirtylabs.com' }],
    'dirtylabs.com',
    isCustomerSupportEmail,
  );
  assert.equal(offsiteFromAgg.length, 0);

  // 9. DB integration: cross-connector signal dedup + contact rejection persistence
  const pool = getPool();
  const { workspaceId } = await ensureSchemaAndSeed(pool);
  const testBrand = await upsertBrandEntity(pool, workspaceId, {
    canonicalName: 'PrecisionTestPods',
    domain: 'precisiontestpods.example',
    icpSegment: 'A1_NATIVE',
    discoverySource: 'SHOPIFY_STOREFRONT_PROBE',
  });
  const sig1 = await upsertSignal(pool, workspaceId, testBrand.id, {
    signalType: 'CATEGORY_GAP',
    trustTier: 'STRUCTURED_FACT',
    severityScore: 18,
    headline: '在售洗衣片但尚无凝珠SKU',
    summary: 'Source A',
    sourceConnectorType: 'SHOPIFY_STOREFRONT_PROBE',
    dedupKey: 'shelf:precisiontestpods.example',
  });
  const sig2 = await upsertSignal(pool, workspaceId, testBrand.id, {
    signalType: 'CATEGORY_GAP',
    trustTier: 'STRUCTURED_FACT',
    severityScore: 18,
    headline: '在售洗衣片但尚无凝珠SKU',
    summary: 'Source B',
    sourceConnectorType: 'SPECIALTY_RETAIL_DIRECTORY',
    dedupKey: 'shelf:precisiontestpods.example',
  });
  assert.equal(sig1, sig2, 'Same dedupKey across connectors must update in place without duplicates');

  const cid = await upsertContact(pool, workspaceId, testBrand.id, {
    fullName: 'Wrong Homonym Person',
    jobTitle: 'Founder',
    seniorityRole: 'FOUNDER',
    email: 'wrong.person@precisiontestpods.example',
    deliverability: 'DELIVERABLE',
    sourceProvider: 'LINKEDIN_PUBLIC_INDEX',
  });
  await pool.query('UPDATE contacts SET rejected_by_user = TRUE WHERE id = $1', [cid]);
  await upsertContact(pool, workspaceId, testBrand.id, {
    fullName: 'Wrong Homonym Person',
    jobTitle: 'Founder',
    seniorityRole: 'FOUNDER',
    email: 'wrong.person@precisiontestpods.example',
    deliverability: 'DELIVERABLE',
    sourceProvider: 'LINKEDIN_PUBLIC_INDEX',
  });
  const rejectedCheck = (await pool.query<{ rejected_by_user: boolean }>('SELECT rejected_by_user FROM contacts WHERE id = $1', [cid])).rows[0];
  assert.equal(rejectedCheck.rejected_by_user, true, 'User-rejected contact must never be resurrected by automated syncs');

  // Cleanup test brand
  await pool.query('DELETE FROM brands WHERE id = $1', [testBrand.id]);
});

test('AIsa: switching same-prefix keys isolates wallet state and distinguishes MCP failure from low balance', async t => {
  const prefix = crypto.randomUUID();
  const old = `${prefix}-old`;
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    const auth = new Headers(options.headers).get('authorization');
    if (auth === `Bearer ${old}`) return Response.json({ ok: true, balance: { available_usd: 0 } });
    if (url === 'https://api.aisa.one/v1/credits/balance' && auth === `Bearer ${prefix}-new`) {
      return Response.json({ available_balance_micros_usd: 1_750_000 });
    }
    return new Response(null, { status: 401 });
  });
  assert.equal((await getAisaAccountStatus(old)).lowBalance, true);
  const next = await getAisaAccountStatus(`${prefix}-new`);
  assert.equal(next.ok, true);
  assert.equal(next.availableUsd, 1.75);
  assert.equal(next.mcpOk, false);
  assert.equal(isAisaInBalanceCooldown(`${prefix}-new`), false);
  const rejected = await getAisaAccountStatus(`${prefix}-rejected`);
  assert.equal(rejected.ok, false);
  assert.equal(rejected.lowBalance, false);
});

test('22. Production hardening: secret key guard, security headers, team & password lifecycle', async () => {
  // 1. Production config guard
  assert.doesNotThrow(() => validateProductionConfig({ NODE_ENV: 'development' }));
  assert.throws(() => validateProductionConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgres://u:p@h/d' }), /BOTEIN_SECRET_KEY/);
  assert.throws(
    () => validateProductionConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgres://u:p@h/d', BOTEIN_SECRET_KEY: DEFAULT_DEV_SECRET_KEY }),
    /BOTEIN_SECRET_KEY/,
  );
  assert.throws(
    () => validateProductionConfig({ NODE_ENV: 'production', DATABASE_URL: 'postgres://u:p@h/d', BOTEIN_SECRET_KEY: 'too-short' }),
    /BOTEIN_SECRET_KEY/,
  );
  assert.doesNotThrow(() =>
    validateProductionConfig({
      NODE_ENV: 'production',
      DATABASE_URL: 'postgres://u:strongpass@postgres:5432/botein',
      BOTEIN_SECRET_KEY: 'a'.repeat(64),
    }),
  );

  // 1b. AIsa optimal waterfall parsers (FullEnrich, Findymail, Scrubby)
  const feHit = parseAisaFullEnrichWorkEmailResponse({
    contact: { most_probable_email: 'Sarah@CleanBrand.com', most_probable_email_status: 'DELIVERABLE' },
  });
  assert.equal(feHit?.email, 'sarah@cleanbrand.com');
  assert.equal(feHit?.deliverability, 'DELIVERABLE');
  assert.equal(
    parseAisaFullEnrichWorkEmailResponse({ contact: { most_probable_email: 'bad@cleanbrand.com', most_probable_email_status: 'INVALID' } }),
    null,
  );
  const feCatch = parseAisaFullEnrichWorkEmailResponse({
    data: { emails: [{ email: 'ops@cleanbrand.com', status: 'CATCH_ALL' }] },
  });
  assert.equal(feCatch?.deliverability, 'CATCH_ALL');

  const fmHit = parseAisaFindymailResponse({ contact: { email: 'alex@podbrand.io', verified: true } });
  assert.equal(fmHit?.email, 'alex@podbrand.io');
  assert.equal(fmHit?.deliverability, 'DELIVERABLE');
  assert.equal(parseAisaFindymailResponse({ contact: { email: 'bad@podbrand.io', verified: false } }), null);

  assert.equal(parseAisaScrubbyVerifyResponse({ status: 'valid', email: 'ceo@brand.com' }).status, 'DELIVERABLE');
  assert.equal(parseAisaScrubbyVerifyResponse({ result: 'invalid' }).status, 'INVALID');
  assert.equal(parseAisaScrubbyVerifyResponse({ status: 'catch_all' }).status, 'CATCH_ALL');
  assert.equal(parseAisaScrubbyVerifyResponse({ status: 'pending' }).status, null);

  const serpApiAisaHits = parseAisaGoogleSearchResponse({
    organic_results: [
      { title: 'Jane Doe - VP Supply Chain', link: 'https://www.linkedin.com/in/janedoe', snippet: 'CleanPods' },
      { title: 'CleanPods Official', link: 'https://cleanpods.com', snippet: 'Laundry pods' },
    ],
  });
  assert.equal(serpApiAisaHits.length, 2);
  assert.equal(serpApiAisaHits[0].url, 'https://www.linkedin.com/in/janedoe');
  assert.equal(serpApiAisaHits[1].url, 'https://cleanpods.com');

  const smartAisaHits = parseAisaGoogleSearchResponse({
    webPages: {
      value: [{ name: 'Dirty Labs | LinkedIn', url: 'https://www.linkedin.com/company/dirtylabs', snippet: 'Bio laundry detergent' }],
    },
  });
  assert.equal(smartAisaHits.length, 1);
  assert.equal(smartAisaHits[0].url, 'https://www.linkedin.com/company/dirtylabs');

  // Precision-preserving search router: executive/LinkedIn/email/trademark queries always hit AIsa first
  assert.equal(isHighPrecisionSearchQuery('"CleanPods" "Jane Doe" site:linkedin.com/in'), true);
  assert.equal(isHighPrecisionSearchQuery('site:importyeti.com/company "CleanPods"'), true);
  assert.equal(isHighPrecisionSearchQuery('"CleanPods" "@cleanpods.com"'), true);
  assert.equal(isHighPrecisionSearchQuery('eco friendly laundry detergent pods brands'), false);

  // 2. Isolated workspace HTTP test for security headers & user/password lifecycle
  const pool = getPool();
  await ensureSchemaAndSeed(pool);
  const slug = `team-test-${Date.now()}`;
  const wsId = (
    await pool.query<{ id: string }>(
      `INSERT INTO workspaces (name, slug) VALUES ('Team Test WS', $1) RETURNING id`,
      [slug],
    )
  ).rows[0].id;

  const server = http.createServer(async (req, res) => {
    await handleApiRequest(pool, wsId, req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  try {
    // Health endpoint includes security headers & no-store
    const health = await fetch(`http://127.0.0.1:${port}/api/v2/health`);
    assert.equal(health.status, 200);
    assert.equal(health.headers.get('x-frame-options'), 'DENY');
    assert.equal(health.headers.get('cache-control'), 'no-store');

    // Seed an OWNER directly with a real login session
    const ownerUsername = `owner_${Date.now()}`;
    const ownerRow = (
      await pool.query<{ id: string }>(
        `INSERT INTO users (workspace_id, username, display_name, email, password_hash, role, status)
         VALUES ($1, $2, 'WS Owner', 'owner@test.local', 'scrypt:00:00', 'OWNER', 'ACTIVE') RETURNING id`,
        [wsId, ownerUsername],
      )
    ).rows[0];
    const ownerToken = `owner-tok-${Date.now()}`;
    await pool.query(
      `INSERT INTO user_sessions (token_hash, user_id, workspace_id, expires_at)
       VALUES (encode(digest($1, 'sha256'), 'hex'), $2, $3, NOW() + INTERVAL '1 day')`,
      [ownerToken, ownerRow.id, wsId],
    );
    const ownerHeaders = { Cookie: `botein_v2_session=${ownerToken}`, 'Content-Type': 'application/json' };

    // OWNER creates a MEMBER
    const memberUsername = `alice_${Date.now()}`;
    const createRes = await fetch(`http://127.0.0.1:${port}/api/v2/users`, {
      method: 'POST',
      headers: ownerHeaders,
      body: JSON.stringify({
        username: memberUsername,
        display_name: 'Alice Sales',
        email: 'alice@test.local',
        password: 'InitialPassword123',
        role: 'MEMBER',
      }),
    });
    assert.equal(createRes.status, 201);
    const createdMember = (await createRes.json()) as { id: string; username: string; role: string };
    assert.equal(createdMember.username, memberUsername);
    assert.equal(createdMember.role, 'MEMBER');

    // MEMBER logs in with initial password
    const loginRes = await fetch(`http://127.0.0.1:${port}/api/v2/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: memberUsername, password: 'InitialPassword123' }),
    });
    assert.equal(loginRes.status, 200);
    const setCookie = loginRes.headers.get('set-cookie') || '';
    const memberCookie = setCookie.split(';')[0];
    assert.match(memberCookie, /^botein_v2_session=/);

    // MEMBER cannot list workspace users (403)
    const memberUsersRes = await fetch(`http://127.0.0.1:${port}/api/v2/users`, {
      headers: { Cookie: memberCookie },
    });
    assert.equal(memberUsersRes.status, 403);

    // MEMBER changes own password
    const pwdRes = await fetch(`http://127.0.0.1:${port}/api/v2/auth/password`, {
      method: 'POST',
      headers: { Cookie: memberCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        current_password: 'InitialPassword123',
        new_password: 'UpdatedPassword456',
      }),
    });
    assert.equal(pwdRes.status, 200);

    // Old password rejected, new password succeeds
    const oldLogin = await fetch(`http://127.0.0.1:${port}/api/v2/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: memberUsername, password: 'InitialPassword123' }),
    });
    assert.equal(oldLogin.status, 401);

    const newLogin = await fetch(`http://127.0.0.1:${port}/api/v2/auth/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: memberUsername, password: 'UpdatedPassword456' }),
    });
    assert.equal(newLogin.status, 200);

    // Last active OWNER cannot disable themselves (422)
    const selfDisable = await fetch(`http://127.0.0.1:${port}/api/v2/users/${ownerRow.id}`, {
      method: 'PATCH',
      headers: ownerHeaders,
      body: JSON.stringify({ status: 'DISABLED' }),
    });
    assert.equal(selfDisable.status, 422);

    // OWNER disables MEMBER -> immediately revokes MEMBER session
    const disableRes = await fetch(`http://127.0.0.1:${port}/api/v2/users/${createdMember.id}`, {
      method: 'PATCH',
      headers: ownerHeaders,
      body: JSON.stringify({ status: 'DISABLED' }),
    });
    assert.equal(disableRes.status, 200);

    const revokedCheck = await fetch(`http://127.0.0.1:${port}/api/v2/opportunities`, {
      headers: { Cookie: memberCookie },
    });
    assert.equal(revokedCheck.status, 401);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await pool.query('DELETE FROM workspaces WHERE id = $1', [wsId]);
    await closePool();
  }
});

test('23. Strict category classification, review sentiment & customs consignee/cargo collision guards', () => {
  // EPA liquid/scented detergents must NOT default to LAUNDRY_PODS or SCENT_BOOSTERS
  assert.deepEqual(
    mapEpaCategories([
      { Name: 'Bio Laundry Detergent Free & Clear', sectorType: 'Laundry Products : Laundry Detergents' },
      { Name: 'Bio Laundry Detergent Signature Scent', sectorType: 'Laundry Products : Laundry Detergents' },
      { Name: 'Bio Laundry Detergent Murasaki Scent', sectorType: 'Laundry Products : Laundry Detergents' },
      { Name: 'Zum Laundry Soap - Lavender', sectorType: 'Laundry Products : Laundry Detergents' },
    ]),
    [],
  );
  assert.deepEqual(
    mapEpaCategories([
      { Name: 'Eco Laundry Detergent Pods 40ct', sectorType: 'Laundry Products : Laundry Detergents' },
      { Name: 'Automatic Dishwasher Tablets', sectorType: 'Automatic Dishwasher Detergents' },
    ]),
    ['LAUNDRY_PODS', 'DISHWASHER_TABLETS'],
  );

  // Storefront scent oil / dropper accessories must NOT match SCENT_BOOSTERS even if body copy mentions "scent booster"
  assert.deepEqual(
    classifyStorefrontSkuCategories(
      'Signature Scent Oil + Glass Dropper',
      'Laundry Accessories',
      '<p>Use our natural scent oil as a scent booster on wool dryer balls.</p>',
    ),
    [],
  );
  assert.deepEqual(
    classifyStorefrontSkuCategories('Lavender In-Wash Scent Booster Beads', 'Laundry Care', ''),
    ['SCENT_BOOSTERS'],
  );

  // Positive Reddit/review comments mentioning "dissolve" + "cold water" must NOT trigger DISSOLUTION_FAILURE
  assert.deepEqual(
    clusterReviewDefects([
      {
        rating: 2,
        text: "Dirty Labs? : r/laundry ... dissolve first and then cold water or whatever you normally wash with. Since I've discovered dirty labs, I've had nothing but great results!",
      },
      {
        rating: 3,
        text: 'Works great in cold water and dissolves completely with no residue.',
      },
    ]),
    [],
  );

  // AIsa shipment parser must NOT fabricate 3402.90 when upstream hs_code is missing
  const parsedNoHs = parseAisaTradeShipmentsResponse({
    data: [
      {
        bill_of_lading: 'SHP999',
        date: '2026-11-05',
        description: 'DIRTY DOG LABS DOG CLEANSING TOWELS (3 ASSORTED SKUS)',
        importer: { name: 'DIRTY DOG LABS LLC C/O FBA', country: 'US' },
        exporter: { name: 'NINGBO RIWAY IMP. & EXP. CO., LTD.', country: 'CN' },
      },
    ],
  });
  assert.equal(parsedNoHs.length, 1);
  assert.equal(parsedNoHs[0].hsCode, '');

  // Consignee alignment blocks cross-industry homonyms ("DIRTY DOG LABS" != "Dirty Labs"; "THE FRESH WAVE FRUIT LLC" != "Fresh Wave")
  assert.equal(doesCustomsConsigneeMatchBrand('DIRTY DOG LABS LLC C/O FBA', 'Dirty Labs'), false);
  assert.equal(doesCustomsConsigneeMatchBrand('THE FRESH WAVE FRUIT LLC', 'Fresh Wave'), false);
  assert.equal(doesCustomsConsigneeMatchBrand('DIRTY LABS INC.', 'Dirty Labs'), true);
  assert.equal(doesCustomsConsigneeMatchBrand('DIRTY LABS LLC C/O FBA', 'Dirty Labs'), true);
  assert.equal(doesCustomsConsigneeMatchBrand('DROPPS HOME CARE LLC', 'Dropps'), true);

  // Cargo guard rejects pet wipes, produce, electronics & microfiber towels even if broad 3402 HS is present
  assert.equal(
    isHouseholdCleaningCustomsCargo('3402.90', 'DIRTY DOG LABS DOG CLEANSING TOWELS (3 ASSORTED SKUS)', 'DIRTY DOG LABS LLC C/O FBA'),
    false,
  );
  assert.equal(isHouseholdCleaningCustomsCargo('3402.90', 'FRESH BLUEBERRIES ON PALLETS', 'THE FRESH WAVE FRUIT LLC'), false);
  assert.equal(isHouseholdCleaningCustomsCargo('3402.90', 'LED DISPLAY', 'OBISHENG TRADE INC.'), false);
  assert.equal(isHouseholdCleaningCustomsCargo('3402.90', 'MICROFIBER TOWEL', 'PURPOSEBUILT BRANDS'), false);
  assert.equal(isHouseholdCleaningCustomsCargo('340250', 'LAUNDRY DETERGENT PODS 60CT', 'DROPPS INC'), true);
});

test('24. World-class engine precision, deliverability safety, multi-script normalization & concurrency primitives', async () => {
  // 1. Multi-script & diacritic-safe company normalization + subdomain/punycode domain normalization
  assert.equal(normalizeCompanyName('Éco Wash Café Inc.'), 'eco wash cafe');
  assert.equal(normalizeCompanyName('さらさ自然洗剤株式会社'), 'さらさ自然洗剤株式会社');
  assert.equal(normalizeCompanyName('라브아 캡슐세제'), '라브아 캡슐세제');
  assert.equal(normalizeDomain('https://store.dropps.com/products/pods'), 'dropps.com');
  assert.equal(normalizeDomain('https://uk.smolproducts.com/'), 'smolproducts.com');
  assert.equal(normalizeDomain('https://www.xn--bcher-kva.de/'), 'xn--bcher-kva.de');

  // 2. Giant parent false-positive fixes & multilingual ownership disclosures
  assert.equal(detectGiantParent('Bold Wash Co', 'boldwash.com').isGiant, false);
  assert.equal(detectGiantParent('Surf Eco Laundry', 'surfeco.com').isGiant, false);
  assert.equal(detectGiantParent('Breeze Clean Home', 'breezeclean.com').isGiant, false);
  assert.equal(detectGiantParent('銀イオン洗濯ボール').isGiant, false);
  assert.equal(detectGiantParent('Bold 2in1 Laundry Pods').isGiant, true);
  assert.equal(detectGiantParent('Surf Excel Matic').isGiant, true);
  assert.equal(detectGiantParent('AEON TOPVALU Laundry').isGiant, true);
  assert.equal(detectGiantOwnershipDisclosure('Eine Marke der Henkel AG & Co. KGaA').isGiant, true);
  assert.equal(detectGiantOwnershipDisclosure('Une marque du groupe Unilever').isGiant, true);

  // 3. Support/legal hyphenated emails blocked (never promoted to OPS_SUPPLY_CHAIN)
  assert.equal(classifyEmailAddress('customer-support@cleanwave.com', 'cleanwave.com').blocked, true);
  assert.equal(classifyEmailAddress('privacy.policy@cleanwave.com', 'cleanwave.com').blocked, true);
  assert.equal(classifyEmailAddress('order-help@cleanwave.com', 'cleanwave.com').blocked, true);
  assert.equal(classifyEmailAddress('maya.lin@cleanwave.com', 'cleanwave.com').accepted, true);

  // 4. AIsa email deliverability parsers reject invalid & never falsely promote unknown to DELIVERABLE
  assert.equal(
    parseAisaFindWorkEmailResponse({
      status: 'found',
      result: { candidates: [{ address: 'bad@brand.com', deliverability: 'undeliverable' }] },
    }),
    null,
  );
  const unknownWork = parseAisaFindWorkEmailResponse({
    status: 'found',
    result: { candidates: [{ address: 'ceo@brand.com', deliverability: 'unknown' }] },
  });
  assert.ok(unknownWork && unknownWork.deliverability !== 'DELIVERABLE');
  assert.equal(
    parseAisaFindymailResponse({ contact: { email: 'bad@brand.com', verified: false, status: 'invalid' } }),
    null,
  );
  const unverifiedFe = parseAisaFullEnrichWorkEmailResponse({
    data: { contact: { most_probable_email: 'ops@brand.com', most_probable_email_status: 'UNKNOWN' } },
  });
  assert.ok(unverifiedFe && unverifiedFe.deliverability === 'MX_VALID');

  // 5. Review defect negation guards & mixed 1-2 star review preservation
  assert.deepEqual(
    clusterReviewDefects([
      { rating: 1, text: 'No residue at all, never leaked, burst of fresh scent every wash, never clumped.' },
    ]),
    [],
  );
  const mixedClusters = clusterReviewDefects([
    { rating: 2, text: 'I love the lavender scent, but the pods never dissolved in cold water and left slimy residue on shirts.' },
    { rating: 1, text: 'Great packaging, however pods did not dissolve and left sticky film on dark clothes.' },
  ]);
  assert.equal(mixedClusters.length, 1);
  assert.equal(mixedClusters[0].signalType, 'DISSOLUTION_FAILURE');
  assert.equal(mixedClusters[0].count, 2);

  // 6. Major NVOCC / 3PL logistics shipper detection
  assert.equal(classifyShipperType('FLEXPORT INTERNATIONAL LLC'), 'LOGISTICS');
  assert.equal(classifyShipperType('KUEHNE + NAGEL INC'), 'LOGISTICS');
  assert.equal(classifyShipperType('EXPEDITORS INTERNATIONAL OF WASHINGTON'), 'LOGISTICS');
  assert.equal(classifyShipperType('TO ORDER OF SHIPPER'), 'LOGISTICS');
  assert.equal(classifyShipperType('NINGBO BRIGHT DAILY CHEMICALS CO., LTD.'), 'FACTORY');

  // 7. Hardware container accessories excluded from laundry pods SKU classification
  assert.deepEqual(classifyStorefrontSkuCategories('Acrylic Laundry Pods Storage Container with Lid', 'Accessories', ''), []);
  assert.deepEqual(classifyStorefrontSkuCategories('Empty Glass Jar Dispenser for Dishwasher Pods', '', ''), []);
  assert.deepEqual(classifyStorefrontSkuCategories('Plant-Based Laundry Detergent Pods 60ct', 'Laundry', ''), ['LAUNDRY_PODS']);

  // 8. Non-laundry pods blocked in country pod rankings while genuine laundry pods pass
  assert.equal(
    isValidLaundryPodListing({ channel: 'GOOGLE_SHOPPING', countryCode: 'US', brandRaw: 'Nespresso', title: 'Vertuo Coffee Pods 50ct', rank: 1, url: '' }),
    false,
  );
  assert.equal(
    isValidLaundryPodListing({ channel: 'LOCAL_RETAIL', countryCode: 'UK', brandRaw: 'JUUL', title: 'Mint Refill Vape Pods 4 pack', rank: 2, url: '' }),
    false,
  );
  assert.equal(
    isValidLaundryPodListing({ channel: 'GOOGLE_SHOPPING', countryCode: 'US', brandRaw: 'Dropps', title: 'Dropps Stain & Odor Laundry Detergent Pods 64ct', rank: 3, url: '' }),
    true,
  );

  // 9. Executive tenure evaluator scans ALL hits (2025/2026 departure in hit #2 overrides hit #1)
  const tenure = evaluateExecutiveTenureFromHits('Jane Doe', 'CleanWave', 'cleanwave.com', [
    { title: 'Jane Doe - COO at CleanWave | LinkedIn', url: 'https://linkedin.com/in/janedoe', content: 'COO at CleanWave' },
    { title: 'Jane Doe - Former COO at CleanWave (2021 - 2025)', url: 'https://news.example.com/move', content: 'Previously COO at CleanWave (2021 - 2025)' },
  ]);
  assert.equal(tenure.status, 'LIKELY_DEPARTED');

  // 10. Expanded WAF / thin HTML detection
  assert.equal(detectBlockedOrThinHtml(406, '<html><body>Not Acceptable</body></html>').reason, 'HTTP_BLOCKED');
  assert.equal(detectBlockedOrThinHtml(200, '<html><body>Please verify you are human - AWS WAF</body></html>').reason, 'WAF_CHALLENGE');

  // 11. Concurrency utilities: TtlLruCache & mapWithConcurrency
  const cache = new TtlLruCache<string, number>(2, 100);
  cache.set('a', 1);
  cache.set('b', 2);
  assert.equal(cache.get('a'), 1); // promotes 'a'
  cache.set('c', 3); // evicts 'b'
  assert.equal(cache.get('b'), undefined);
  assert.equal(cache.get('a'), 1);
  assert.equal(cache.get('c'), 3);

  let active = 0;
  let maxActive = 0;
  const results = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 2, async (n) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 10));
    active--;
    return n * 10;
  });
  assert.deepEqual(results, [10, 20, 30, 40, 50, 60]);
  assert.ok(maxActive <= 2, `Concurrency exceeded limit: ${maxActive}`);

  // 12. Keenable search response parser & keyless LinkedIn domain guard
  const kHits = parseKeenableSearchResponse(
    {
      results: [
        { title: 'Dropps Official', url: 'https://dropps.com', snippet: '## Why Dropps\nPlant-based\npods' },
        { title: 'Duplicate', url: 'https://DROPPS.COM', snippet: 'dup' },
        { title: 'Invalid URL', url: 'ftp://bad.example.com', snippet: 'skip' },
        { title: 'Reddit Review', url: 'https://reddit.com/r/laundry/123', snippet: 'Pod left sticky residue' },
      ],
    },
    5,
  );
  assert.equal(kHits.length, 2);
  assert.equal(kHits[0].url, 'https://dropps.com');
  assert.equal(kHits[0].content, 'Why Dropps Plant-based pods');
  assert.equal(shouldSkipKeylessKeenableQuery('site:linkedin.com/in "Dropps" Founder'), true);
  assert.equal(shouldSkipKeylessKeenableQuery('site:reddit.com/r/laundry "Dropps"'), false);
});

test('LinkedIn company & person homonym guards reject Proofed editing/bakery and off-industry collisions', () => {
  assert.equal(evaluateCompanyLinkedinSearchHit({
    brandName: 'Blueland', domain: 'blueland.com', url: 'https://www.linkedin.com/company/blueland-software',
    title: 'Blueland Software | LinkedIn', content: 'Software engineering at www.myblueland.com',
  }).accepted, false);
  // 1. Search hit gate: Proofed! laundry brand must NEVER bind to Proofed editing company
  assert.equal(
    evaluateCompanyLinkedinSearchHit({
      brandName: 'Proofed!',
      domain: null,
      url: 'https://www.linkedin.com/company/proofed',
      title: 'Proofed | LinkedIn',
      content: 'Outsourced Content Editing Services for Business. Professional editing and proofreading services.',
    }).accepted,
    false,
  );
  assert.equal(
    evaluateCompanyLinkedinSearchHit({
      brandName: 'Freddie',
      domain: 'buyfreddie.com',
      url: 'https://www.linkedin.com/company/freddie-mac',
      title: 'Freddie Mac | LinkedIn',
      content: 'Making home possible across the United States mortgage market.',
    }).accepted,
    false,
  );
  assert.equal(
    evaluateCompanyLinkedinSearchHit({
      brandName: 'Grab Green',
      domain: 'grabgreenhome.com',
      url: 'https://www.linkedin.com/company/grove-collaborative',
      title: 'Grove Collaborative | LinkedIn',
      content: 'Sustainable home care and laundry cleaning essentials.',
    }).accepted,
    false,
  );
  assert.equal(
    evaluateCompanyLinkedinSearchHit({
      brandName: 'Blueland',
      domain: 'blueland.com',
      url: 'https://www.linkedin.com/company/liveblueland?trk=public',
      title: 'Blueland | LinkedIn',
      content: 'Reimagining eco-friendly cleaning products and laundry detergent tablets at blueland.com.',
    }).accepted,
    true,
  );

  // 2. Stored LinkedIn URL hygiene auditor
  assert.equal(
    auditStoredCompanyLinkedinUrl({
      brandName: 'Proofed!',
      domain: 'liveproofed.com',
      linkedinUrl: 'https://www.linkedin.com/company/proofed',
    }).valid,
    false,
  );
  assert.equal(
    auditStoredCompanyLinkedinUrl({
      brandName: 'Nature Clean',
      domain: 'natureclean.ca',
      linkedinUrl: 'https://www.linkedin.com/company/force-of-nature-clean',
    }).valid,
    false,
  );
  assert.equal(
    auditStoredCompanyLinkedinUrl({
      brandName: 'Rockin Green',
      domain: 'rockingreen.com',
      linkedinUrl: 'https://www.linkedin.com/company/rockin',
    }).valid,
    false,
  );
  assert.equal(
    auditStoredCompanyLinkedinUrl({
      brandName: 'Blueland',
      domain: 'blueland.com',
      linkedinUrl: 'https://www.linkedin.com/company/liveblueland',
    }).valid,
    true,
  );
  assert.equal(
    auditStoredCompanyLinkedinUrl({
      brandName: "Cot'n Wash Inc.",
      domain: 'dropps.com',
      linkedinUrl: 'https://www.linkedin.com/company/dropps',
    }).valid,
    true,
  );

  // 3. Executive LinkedIn homonym guard: keep real Proofed! founder, block editing/bakery/zero-proof namesakes
  const realFounder = extractPersonFromSearchHit(
    {
      title: 'Sherry Berkley - Founder & CEO @ Proofed · Creator of Plastic-Free Laundry Sheets | LinkedIn',
      url: 'https://www.linkedin.com/in/sherry-berkley',
      content: 'Founder & CEO at Proofed! plastic-free laundry detergent sheets.',
    },
    'Proofed',
    'liveproofed.com',
  );
  assert.ok(realFounder && realFounder.fullName === 'Sherry Berkley');

  assert.equal(
    extractPersonFromSearchHit(
      {
        title: 'Adam Harvey - Co-founder & CEO · Editing AI and human content | LinkedIn',
        url: 'https://www.linkedin.com/in/adamjohnharvey',
        content: 'Co-founder & CEO at Proofed. Outsourced content editing and proofreading.',
      },
      'Proofed',
      'liveproofed.com',
    ),
    null,
  );
  assert.equal(
    extractPersonFromSearchHit(
      {
        title: 'Jeremiah Richardson - Owner/Head Baker · Proofed Bread Co. | LinkedIn',
        url: 'https://www.linkedin.com/in/jeremiah-richardson-a1587382',
        content: 'Owner/Head Baker at Proofed Bread Co.',
      },
      'Proofed',
      'liveproofed.com',
    ),
    null,
  );
  assert.equal(
    extractPersonFromSearchHit(
      {
        title: 'Chirasmita K. - Operations @ 222 · Co-Founder @ Zero Proofed | LinkedIn',
        url: 'https://www.linkedin.com/in/chirasmitakompella',
        content: 'Co-Founder at Zero Proofed.',
      },
      'Proofed',
      'liveproofed.com',
    ),
    null,
  );
  assert.equal(
    extractPersonFromSearchHit(
      {
        title: 'Meike Buchte - Owner and Editor · Proofed Right LLC | LinkedIn',
        url: 'https://www.linkedin.com/in/meike-buchte-257a4a162',
        content: 'Owner and Editor at Proofed Right LLC.',
      },
      'Proofed',
      'liveproofed.com',
    ),
    null,
  );
});
