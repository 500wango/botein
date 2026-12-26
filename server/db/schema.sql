CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- 1. Workspaces & Budget Guardrails
CREATE TABLE IF NOT EXISTS workspaces (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  slug TEXT NOT NULL UNIQUE,
  supported_markets TEXT[] NOT NULL DEFAULT ARRAY['US', 'CA'],
  supported_categories TEXT[] NOT NULL DEFAULT ARRAY['LAUNDRY_PODS', 'DISHWASHER_TABLETS', 'SCENT_BOOSTERS', 'LAUNDRY_SHEETS'],
  monthly_api_budget_usd NUMERIC(10, 4) NOT NULL DEFAULT 120.0000,
  spent_this_month_usd NUMERIC(10, 4) NOT NULL DEFAULT 0.0000,
  budget_month TEXT NOT NULL DEFAULT to_char(NOW() AT TIME ZONE 'UTC', 'YYYY-MM'),
  excluded_brand_patterns TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Users & Sessions
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  username TEXT NOT NULL,
  display_name TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'OWNER' CHECK (role IN ('OWNER', 'MEMBER')),
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, username)
);

CREATE TABLE IF NOT EXISTS user_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Factory Capability Profile
CREATE TABLE IF NOT EXISTS factory_profiles (
  workspace_id UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  factory_name TEXT NOT NULL,
  website TEXT NOT NULL,
  monthly_capacity_units INTEGER NOT NULL DEFAULT 20000000,
  supported_markets TEXT[] NOT NULL DEFAULT ARRAY['US', 'CA'],
  prohibited_markets TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  supported_categories TEXT[] NOT NULL DEFAULT ARRAY['LAUNDRY_PODS', 'DISHWASHER_TABLETS', 'SCENT_BOOSTERS', 'LAUNDRY_SHEETS'],
  service_modes TEXT[] NOT NULL DEFAULT ARRAY['OEM', 'ODM'],
  certifications JSONB NOT NULL DEFAULT '[]'::JSONB,
  core_advantages TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Factory Pain-Matched Solution Cards
CREATE TABLE IF NOT EXISTS factory_solution_cards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  title TEXT NOT NULL,
  english_pitch_hook TEXT NOT NULL,
  target_categories TEXT[] NOT NULL DEFAULT ARRAY['LAUNDRY_PODS'],
  target_signal_types TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  target_icp_segments TEXT[] NOT NULL DEFAULT ARRAY['A1_NATIVE', 'A2_ADJACENT'],
  moq_quantity INTEGER NOT NULL DEFAULT 20000,
  moq_unit TEXT NOT NULL DEFAULT 'pods',
  lead_time_days TEXT NOT NULL DEFAULT '25-30 days',
  key_specs JSONB NOT NULL DEFAULT '{}'::JSONB,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, code)
);

-- 5. Pluggable Data Source Connectors & ROI Stats
CREATE TABLE IF NOT EXISTS source_connectors (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  connector_type TEXT NOT NULL,
  display_name TEXT NOT NULL,
  layer TEXT NOT NULL,
  cost_tier TEXT NOT NULL DEFAULT 'FREE' CHECK (cost_tier IN ('FREE', 'FUNNEL_PAID', 'HYBRID')),
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  credentials_enc TEXT NOT NULL DEFAULT '',
  schedule_minutes INTEGER NOT NULL DEFAULT 1440,
  config JSONB NOT NULL DEFAULT '{}'::JSONB,
  stats JSONB NOT NULL DEFAULT '{"discovered_brands":0,"qualified_opps":0,"emails_sent":0,"positive_replies":0,"bounces":0,"spent_usd":0}'::JSONB,
  last_sync_at TIMESTAMPTZ,
  last_status TEXT NOT NULL DEFAULT 'IDLE',
  last_error TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, connector_type)
);

-- 6. Source Sync & Deep-Dive Execution Runs
CREATE TABLE IF NOT EXISTS source_sync_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  connector_type TEXT NOT NULL,
  trigger_mode TEXT NOT NULL CHECK (trigger_mode IN ('RADAR', 'DEEP_DIVE', 'IMPORT', 'MANUAL')),
  target_hint TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL CHECK (status IN ('RUNNING', 'SUCCEEDED', 'PARTIAL', 'FAILED')),
  metrics JSONB NOT NULL DEFAULT '{}'::JSONB,
  error_message TEXT NOT NULL DEFAULT '',
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);

-- 7. Canonical Brand Entities (with pg_trgm corporate/alias resolution)
CREATE TABLE IF NOT EXISTS brands (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  canonical_name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  normalized_domain TEXT,
  website TEXT NOT NULL DEFAULT '',
  aliases TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  parent_company TEXT NOT NULL DEFAULT '',
  icp_segment TEXT NOT NULL DEFAULT 'A1_NATIVE' CHECK (icp_segment IN ('A1_NATIVE', 'A2_ADJACENT', 'B_DISTRIBUTOR', 'EXCLUDED_GIANT', 'SELF_MANUFACTURER', 'BELOW_MOQ', 'REJECTED')),
  exclusion_reason TEXT NOT NULL DEFAULT '',
  hq_country TEXT NOT NULL DEFAULT 'US',
  estimated_headcount INTEGER,
  estimated_monthly_units INTEGER,
  estimated_monthly_traffic INTEGER,
  storefront_platform TEXT NOT NULL DEFAULT 'UNKNOWN',
  amazon_store_url TEXT NOT NULL DEFAULT '',
  linkedin_url TEXT NOT NULL DEFAULT '',
  product_categories TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  discovery_sources TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  first_seen_source TEXT NOT NULL DEFAULT '',
  metadata JSONB NOT NULL DEFAULT '{}'::JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_brands_ws_domain
  ON brands (workspace_id, normalized_domain)
  WHERE normalized_domain IS NOT NULL AND normalized_domain <> '';

CREATE INDEX IF NOT EXISTS idx_brands_norm_name_trgm
  ON brands USING GIN (normalized_name gin_trgm_ops);

-- Progress for mutable directories/rankings. Empty signature = retry, not completed.
CREATE TABLE IF NOT EXISTS source_candidates (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  connector_type TEXT NOT NULL,
  candidate_key TEXT NOT NULL,
  signature TEXT NOT NULL,
  brand_id UUID REFERENCES brands(id) ON DELETE CASCADE,
  needs_scoring BOOLEAN NOT NULL DEFAULT FALSE,
  checked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, connector_type, candidate_key)
);

-- 8. Structured Shelf SKUs (Shopify / Amazon / Retail)
CREATE TABLE IF NOT EXISTS brand_skus (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  brand_id UUID NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('SHOPIFY', 'WOOCOMMERCE', 'AMAZON', 'RETAIL', 'EPA_REGISTRY')),
  external_sku_id TEXT NOT NULL,
  category TEXT NOT NULL,
  title TEXT NOT NULL,
  pack_count INTEGER,
  price_usd NUMERIC(10, 2),
  price_per_unit NUMERIC(10, 4),
  chamber_type TEXT NOT NULL DEFAULT '',
  packaging_format TEXT NOT NULL DEFAULT '',
  monthly_bought_badge TEXT NOT NULL DEFAULT '',
  bsr_rank INTEGER,
  rating NUMERIC(3, 2),
  review_count INTEGER,
  in_stock BOOLEAN NOT NULL DEFAULT TRUE,
  product_url TEXT NOT NULL DEFAULT '',
  raw_attributes JSONB NOT NULL DEFAULT '{}'::JSONB,
  observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, brand_id, channel, external_sku_id)
);

-- 8b. Country-by-Country Top 10-50 Local Brand Category Rankings
CREATE TABLE IF NOT EXISTS brand_market_rankings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  brand_id UUID NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  country_code TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'LAUNDRY_PODS',
  raw_rank INTEGER NOT NULL,
  challenger_rank INTEGER NOT NULL,
  presence_score NUMERIC(10, 2) NOT NULL DEFAULT 0,
  sku_count INTEGER NOT NULL DEFAULT 1,
  est_monthly_units INTEGER,
  avg_price_local NUMERIC(10, 2),
  currency TEXT NOT NULL DEFAULT 'USD',
  channel_sources TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  local_origin_status TEXT NOT NULL DEFAULT 'UNKNOWN',
  evidence_urls TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, brand_id, country_code, category)
);

CREATE INDEX IF NOT EXISTS idx_bmr_ws_country_rank
  ON brand_market_rankings (workspace_id, country_code, raw_rank);

CREATE OR REPLACE VIEW dossier_skus AS
  SELECT * FROM brand_skus WHERE NOT (channel = 'EPA_REGISTRY' AND external_sku_id LIKE 'USDA-%');

-- 9. Customs Maritime Bills of Lading
CREATE TABLE IF NOT EXISTS customs_shipments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  brand_id UUID REFERENCES brands(id) ON DELETE SET NULL,
  fingerprint TEXT NOT NULL,
  consignee_raw TEXT NOT NULL,
  consignee_normalized TEXT NOT NULL,
  shipper_raw TEXT NOT NULL,
  shipper_type TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (shipper_type IN ('FACTORY', 'TRADING_CO', 'LOGISTICS', 'UNKNOWN')),
  shipper_country TEXT NOT NULL DEFAULT '',
  hs_code TEXT NOT NULL DEFAULT '',
  product_desc TEXT NOT NULL DEFAULT '',
  teu_count NUMERIC(8, 2),
  weight_kg NUMERIC(12, 2),
  arrival_date DATE,
  source_ref TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, fingerprint)
);

CREATE INDEX IF NOT EXISTS idx_customs_consignee_trgm
  ON customs_shipments USING GIN (consignee_normalized gin_trgm_ops);

ALTER TABLE customs_shipments ALTER COLUMN teu_count DROP NOT NULL,
  ALTER COLUMN teu_count DROP DEFAULT, ALTER COLUMN shipper_country SET DEFAULT '',
  ADD COLUMN IF NOT EXISTS evidence_state TEXT NOT NULL DEFAULT 'PENDING';

-- Legacy imports defaulted missing volume to 1. Preserve the raw value, not the inference.
CREATE OR REPLACE VIEW reported_shipments AS
  SELECT DISTINCT ON (workspace_id, brand_id, CASE WHEN starts_with(source_ref, 'AISA_TRADE_BOL:') THEN source_ref ELSE fingerprint END)
    id, workspace_id, brand_id, fingerprint, consignee_raw, consignee_normalized, shipper_raw, shipper_type,
    shipper_country, hs_code, product_desc, CASE WHEN evidence_state = 'REPORTED' THEN teu_count END AS teu_count,
    weight_kg, arrival_date, source_ref, created_at
  FROM customs_shipments
  WHERE evidence_state IN ('REPORTED', 'LEGACY_MATCH') AND (hs_code <> '' OR product_desc <> '')
    AND (arrival_date IS NULL OR arrival_date <= CURRENT_DATE)
    AND lower(source_ref) !~ '^(aisa_peer_hunt:|aisa_trade_co:|importyeti_public_index|https?://([a-z0-9-]+\.)?importyeti\.com/)'
  ORDER BY workspace_id, brand_id, CASE WHEN starts_with(source_ref, 'AISA_TRADE_BOL:') THEN source_ref ELSE fingerprint END,
           (evidence_state = 'REPORTED') DESC, created_at DESC, id;

-- 10. Quantified Commercial Signals & Grounded Evidence
CREATE TABLE IF NOT EXISTS commercial_signals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  brand_id UUID NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  sku_id UUID REFERENCES brand_skus(id) ON DELETE SET NULL,
  fingerprint TEXT NOT NULL,
  signal_type TEXT NOT NULL,
  trust_tier TEXT NOT NULL CHECK (trust_tier IN ('STRUCTURED_FACT', 'AGGREGATED_SIGNAL', 'INFERRED_HYPOTHESIS')),
  severity_score INTEGER NOT NULL DEFAULT 15,
  sample_size INTEGER NOT NULL DEFAULT 1,
  headline TEXT NOT NULL,
  summary TEXT NOT NULL,
  verbatim_quotes JSONB NOT NULL DEFAULT '[]'::JSONB,
  source_connector_type TEXT NOT NULL,
  source_url TEXT NOT NULL DEFAULT '',
  observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, fingerprint)
);

-- Quarantine recognizable legacy misattributions without deleting their source records.
CREATE OR REPLACE VIEW dossier_signals AS
  SELECT s.id, s.workspace_id, s.brand_id, s.sku_id, s.fingerprint, s.signal_type, s.trust_tier, s.severity_score, s.sample_size,
    CASE WHEN s.signal_type = 'AD_SCALING_MOMENTUM' THEN 'Meta 广告库检索命中 ' || s.sample_size || ' 条广告，投放趋势待核实'
      ELSE s.headline END AS headline,
    s.summary, s.verbatim_quotes, s.source_connector_type, s.source_url, s.observed_at,
    (s.trust_tier <> 'INFERRED_HYPOTHESIS' AND
    s.signal_type NOT IN ('LOCAL_MARKET_TOP_50','LOCAL_MARKET_PRESENCE','CUSTOMS_INDEX_HINT','USDA_BIOPREFERRED_HINT')) AS usable_for_outreach
  FROM commercial_signals s
  WHERE NOT (s.source_connector_type = 'EPA_USDA_REGISTRY' AND s.verbatim_quotes::text LIKE '%EPA Id: USDA-%')
    -- The ad parser requires at least two creatives. Legacy page-only hits used sample_size = 1.
    AND (s.signal_type <> 'AD_SCALING_MOMENTUM' OR s.sample_size >= 2)
    AND (s.signal_type <> 'SOURCING_REQUEST' OR EXISTS (
      SELECT 1 FROM brands b WHERE b.id = s.brand_id AND b.workspace_id = s.workspace_id
        AND b.metadata->>'website_verified' = 'true' AND b.metadata->>'sourcing_request_url' = s.source_url
        AND regexp_replace(split_part(s.source_url, '/', 3), '^(www|shop|store|us|uk|eu|ca|m)\.', '') = b.normalized_domain
    ))
    AND (s.signal_type NOT IN ('SOURCING_REQUEST','STOCKOUT_DELAY','AD_SCALING_MOMENTUM') OR s.observed_at >= NOW() - INTERVAL '30 days')
    AND (s.signal_type <> 'STOCKOUT_DELAY' OR EXISTS (
      SELECT 1 FROM dossier_skus k WHERE k.id = s.sku_id AND k.brand_id = s.brand_id AND k.workspace_id = s.workspace_id AND NOT k.in_stock
    ))
    AND NOT (s.signal_type IN ('TRADING_CO_IMPORTER','OEM_IMPORTER') AND (
      (s.headline LIKE '% TEU%' AND EXISTS (SELECT 1 FROM reported_shipments r
        WHERE r.workspace_id = s.workspace_id AND r.brand_id = s.brand_id AND r.teu_count IS NULL)) OR
      lower(s.source_url) ~ '^https?://([a-z0-9-]+\.)?importyeti\.com/' OR
      NOT EXISTS (SELECT 1 FROM reported_shipments r WHERE r.workspace_id = s.workspace_id AND r.brand_id = s.brand_id
        AND (s.signal_type <> 'TRADING_CO_IMPORTER' OR r.shipper_type = 'TRADING_CO'))
    ));

CREATE OR REPLACE VIEW pitch_signals AS
  SELECT * FROM dossier_signals WHERE usable_for_outreach AND observed_at >= NOW() - INTERVAL '180 days'
    AND source_connector_type NOT IN ('EPA_USDA_REGISTRY','CUSTOMS_BOL_ENGINE');

-- 11. Decision-Maker Contacts & Deliverability
CREATE TABLE IF NOT EXISTS contacts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  brand_id UUID NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  full_name TEXT NOT NULL,
  job_title TEXT NOT NULL DEFAULT '',
  seniority_role TEXT NOT NULL DEFAULT 'OPS_SUPPLY_CHAIN' CHECK (seniority_role IN ('FOUNDER', 'OPS_SUPPLY_CHAIN', 'SOURCING', 'PRODUCT_DEV', 'BUYER', 'WHOLESALE_CHANNEL', 'GENERIC_FALLBACK', 'OTHER_IRRELEVANT')),
  email TEXT NOT NULL DEFAULT '',
  deliverability TEXT NOT NULL DEFAULT 'UNCHECKED' CHECK (deliverability IN ('DELIVERABLE', 'CATCH_ALL', 'MX_VALID', 'LINKEDIN_ONLY', 'INVALID', 'CS_BLOCKED', 'UNCHECKED')),
  linkedin_url TEXT NOT NULL DEFAULT '',
  source_provider TEXT NOT NULL DEFAULT '',
  source_url TEXT NOT NULL DEFAULT '',
  confidence_score INTEGER NOT NULL DEFAULT 50,
  tenure_status TEXT NOT NULL DEFAULT 'UNCONFIRMED' CHECK (tenure_status IN ('ACTIVE_CONFIRMED', 'LIKELY_DEPARTED', 'UNCONFIRMED')),
  verification_notes TEXT NOT NULL DEFAULT '',
  rejected_by_user BOOLEAN NOT NULL DEFAULT FALSE,
  verified_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_ws_brand_email
  ON contacts (workspace_id, brand_id, email)
  WHERE email <> '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_ws_brand_linkedin
  ON contacts (workspace_id, brand_id, linkedin_url)
  WHERE linkedin_url <> '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_contacts_ws_brand_name_only
  ON contacts (workspace_id, brand_id, LOWER(TRIM(full_name)))
  WHERE email = '' AND linkedin_url = '';

ALTER TABLE contacts ADD COLUMN IF NOT EXISTS confidence_score INTEGER NOT NULL DEFAULT 50;
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS tenure_status TEXT NOT NULL DEFAULT 'UNCONFIRMED';
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS verification_notes TEXT NOT NULL DEFAULT '';
ALTER TABLE contacts ADD COLUMN IF NOT EXISTS rejected_by_user BOOLEAN NOT NULL DEFAULT FALSE;
CREATE OR REPLACE VIEW eligible_contacts AS
  SELECT c.*, (email <> '' AND deliverability IN ('DELIVERABLE','MX_VALID','CATCH_ALL') AND
    (seniority_role = 'WHOLESALE_CHANNEL' OR (tenure_status = 'ACTIVE_CONFIRMED' AND seniority_role <> 'GENERIC_FALLBACK'))) AS preferred_email
  FROM contacts c
  WHERE NOT rejected_by_user AND tenure_status <> 'LIKELY_DEPARTED'
    AND deliverability NOT IN ('INVALID','CS_BLOCKED') AND seniority_role <> 'OTHER_IRRELEVANT';

-- 12. Scored Opportunities (Battlecards)
CREATE TABLE IF NOT EXISTS opportunities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  brand_id UUID NOT NULL REFERENCES brands(id) ON DELETE CASCADE,
  primary_category TEXT NOT NULL DEFAULT 'LAUNDRY_PODS',
  recommended_categories TEXT[] NOT NULL DEFAULT ARRAY['LAUNDRY_PODS'],
  matched_solution_card_id UUID REFERENCES factory_solution_cards(id) ON DELETE SET NULL,
  total_score INTEGER NOT NULL DEFAULT 0,
  icp_fit_score INTEGER NOT NULL DEFAULT 0,
  supply_openness_score INTEGER NOT NULL DEFAULT 0,
  timing_signal_score INTEGER NOT NULL DEFAULT 0,
  reachability_score INTEGER NOT NULL DEFAULT 0,
  score_breakdown JSONB NOT NULL DEFAULT '{}'::JSONB,
  why_now_summary TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'READY_FOR_BATTLE' CHECK (status IN (
    'READY_FOR_BATTLE',
    'HIGH_FIT_NEEDS_CONTACT',
    'WATCHLIST',
    'SENT',
    'FOLLOW_UP_DUE',
    'REPLIED',
    'MEETING',
    'SAMPLE',
    'QUOTATION',
    'WON',
    'LOST',
    'DISQUALIFIED'
  )),
  disqualify_reason TEXT NOT NULL DEFAULT '',
  assigned_to TEXT NOT NULL DEFAULT '',
  primary_source_attribution TEXT NOT NULL DEFAULT '',
  next_followup_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, brand_id)
);

-- 13. Grounded Multi-Channel Outreach Messages & Reply Attribution
CREATE TABLE IF NOT EXISTS outreach_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  opportunity_id UUID NOT NULL REFERENCES opportunities(id) ON DELETE CASCADE,
  contact_id UUID REFERENCES contacts(id) ON DELETE SET NULL,
  solution_card_id UUID REFERENCES factory_solution_cards(id) ON DELETE SET NULL,
  step_number INTEGER NOT NULL DEFAULT 1,
  channel TEXT NOT NULL DEFAULT 'EMAIL' CHECK (channel IN ('EMAIL', 'LINKEDIN')),
  subject TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL,
  fact_citations JSONB NOT NULL DEFAULT '[]'::JSONB,
  validation_passed BOOLEAN NOT NULL DEFAULT TRUE,
  generation_mode TEXT NOT NULL DEFAULT 'TEMPLATE_FALLBACK' CHECK (generation_mode IN ('AI', 'TEMPLATE_FALLBACK')),
  generation_error TEXT NOT NULL DEFAULT '',
  persona_angle TEXT NOT NULL DEFAULT '',
  pitch_language TEXT NOT NULL DEFAULT 'en',
  status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'SENT', 'COPIED', 'BOUNCED', 'REPLIED')),
  smtp_message_id TEXT NOT NULL DEFAULT '',
  reply_sentiment TEXT NOT NULL DEFAULT 'NONE' CHECK (reply_sentiment IN ('NONE', 'POSITIVE', 'NEUTRAL', 'NEGATIVE', 'BOUNCED')),
  reply_snippet TEXT NOT NULL DEFAULT '',
  approved_by TEXT NOT NULL DEFAULT '',
  sent_at TIMESTAMPTZ,
  replied_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- An old draft can outlive the facts it cites. Keep the original; require regeneration before sending.
CREATE OR REPLACE VIEW drafts_needing_review AS
  SELECT m.id, m.workspace_id, m.channel FROM outreach_messages m
  JOIN opportunities o ON o.id = m.opportunity_id AND o.workspace_id = m.workspace_id
  WHERE m.status IN ('DRAFT','COPIED') AND m.sent_at IS NULL AND (
    -- Some old templates cited a shelf SKU while claiming sales, a private label or a trading intermediary.
    m.body ~* '(strong shelf traction|currently ships through|private-label & retail household detergent program)'
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(m.fact_citations) c
      WHERE (c->>'kind' = 'SIGNAL' AND NOT EXISTS (
        SELECT 1 FROM pitch_signals s WHERE s.workspace_id = m.workspace_id AND s.brand_id = o.brand_id
          AND s.id::text = c->>'id' AND s.headline = COALESCE(c->>'excerpt', s.headline)
      )) OR (c->>'kind' = 'SKU' AND NOT EXISTS (
        SELECT 1 FROM dossier_skus k WHERE k.workspace_id = m.workspace_id AND k.brand_id = o.brand_id
          AND k.id::text = c->>'id' AND k.channel <> 'EPA_REGISTRY' AND k.title = COALESCE(c->>'excerpt', k.title)
      ))
    )
  );

-- 14. Bound Rep Mailboxes (SMTP/IMAP) & Workspace Suppression List
CREATE TABLE IF NOT EXISTS mail_accounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  sender_name TEXT NOT NULL,
  sender_email TEXT NOT NULL,
  smtp_host TEXT NOT NULL,
  smtp_port INTEGER NOT NULL DEFAULT 465,
  smtp_secure BOOLEAN NOT NULL DEFAULT TRUE,
  smtp_user TEXT NOT NULL,
  smtp_pass_enc TEXT NOT NULL,
  imap_host TEXT NOT NULL DEFAULT '',
  imap_port INTEGER NOT NULL DEFAULT 993,
  imap_secure BOOLEAN NOT NULL DEFAULT TRUE,
  daily_send_limit INTEGER NOT NULL DEFAULT 40,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  last_checked_at TIMESTAMPTZ,
  last_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, sender_email)
);

-- Mailboxes are defined after messages; these additions also upgrade existing installations.
ALTER TABLE outreach_messages ADD COLUMN IF NOT EXISTS mail_account_id UUID REFERENCES mail_accounts(id) ON DELETE SET NULL;
ALTER TABLE outreach_messages ADD COLUMN IF NOT EXISTS recipient_email TEXT NOT NULL DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_outreach_mailbox_sent ON outreach_messages (mail_account_id, sent_at DESC);
CREATE TABLE IF NOT EXISTS processed_inbound_mail (
  mail_account_id UUID NOT NULL REFERENCES mail_accounts(id) ON DELETE CASCADE,
  message_key TEXT NOT NULL,
  PRIMARY KEY (mail_account_id, message_key)
);

CREATE TABLE IF NOT EXISTS suppression_list (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email_or_domain TEXT NOT NULL,
  reason TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'MANUAL',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, email_or_domain)
);

-- Performance composite indexes for inbox listing, dossier detail, and sync history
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
