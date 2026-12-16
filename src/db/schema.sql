-- TedixHunt API schema (PostgreSQL)
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Retired identities use NULL so anonymization cannot collide and releases the original email.
  email TEXT UNIQUE,
  password_hash TEXT,
  role TEXT NOT NULL,
  name TEXT,
  is_guest BOOLEAN NOT NULL DEFAULT FALSE,
  tedix_user_id TEXT UNIQUE,
  account_status TEXT NOT NULL DEFAULT 'active'
    CHECK (account_status IN ('active', 'blocked', 'retired')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- users.role is transitional compatibility data; user_roles is authoritative.
CREATE TABLE IF NOT EXISTS user_roles (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('participant', 'organizer', 'creator', 'admin')),
  PRIMARY KEY (user_id, role)
);

CREATE TABLE IF NOT EXISTS organizations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  description TEXT,
  owner_id UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS organization_members (
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (organization_id, user_id)
);

CREATE TABLE IF NOT EXISTS organizer_applications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  organization_name TEXT NOT NULL,
  organization_type TEXT NOT NULL CHECK (
    organization_type IN ('school', 'ngo', 'community', 'other')
  ),
  reason TEXT NOT NULL,
  phone TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (
    status IN ('pending', 'approved', 'rejected')
  ),
  reviewed_at TIMESTAMPTZ,
  reviewed_by UUID REFERENCES users(id),
  user_id UUID REFERENCES users(id),
  organization_id UUID REFERENCES organizations(id),
  activation_token_hash TEXT,
  activation_expires_at TIMESTAMPTZ,
  activated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS organizer_applications_activation_token_hash_key
  ON organizer_applications (activation_token_hash) WHERE activation_token_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS creator_applications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected')),
  reviewed_at TIMESTAMPTZ,
  reviewed_by UUID REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS creator_applications_status_created_at_idx
  ON creator_applications (status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS creator_applications_pending_user_key
  ON creator_applications (user_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS professional_activation_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  purpose TEXT NOT NULL CHECK (
    purpose IN ('admin_activation', 'organizer_activation', 'creator_activation')
  ),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID NOT NULL REFERENCES users(id)
);

CREATE UNIQUE INDEX IF NOT EXISTS professional_activation_tokens_active_user_purpose_key
  ON professional_activation_tokens (user_id, purpose) WHERE consumed_at IS NULL;

-- The Creator framework is the available construction system; a Template is one concrete reusable implementation.
CREATE TABLE IF NOT EXISTS hunt_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key TEXT NOT NULL UNIQUE,
  origin TEXT NOT NULL CHECK (origin IN ('platform', 'creator')),
  -- Provenance only: a Creator account does not own platform content lifecycle.
  created_by_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK (status IN ('draft', 'submitted', 'changes_requested', 'approved')),
  submitted_version INTEGER CHECK (submitted_version IS NULL OR submitted_version >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (origin = 'platform' OR created_by_user_id IS NOT NULL),
  CHECK (status <> 'draft' OR submitted_version IS NULL),
  CHECK (status <> 'submitted' OR submitted_version IS NOT NULL),
  CHECK (origin <> 'creator' OR status <> 'approved' OR submitted_version IS NOT NULL),
  CHECK (origin <> 'creator' OR status <> 'changes_requested' OR submitted_version IS NOT NULL)
);

-- A Template version is an immutable implementation snapshot, not a catalog of framework options.
CREATE TABLE IF NOT EXISTS hunt_template_versions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id UUID NOT NULL REFERENCES hunt_templates(id) ON DELETE CASCADE,
  version INTEGER NOT NULL CHECK (version >= 1),
  content JSONB NOT NULL,
  origin TEXT NOT NULL CHECK (origin IN ('platform', 'creator')),
  -- Provenance only: a Creator account does not own platform content lifecycle.
  created_by_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (template_id, version),
  CHECK (origin = 'platform' OR created_by_user_id IS NOT NULL)
);

DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'hunt_templates_submitted_version_fkey'
      AND conrelid = 'hunt_templates'::regclass
  ) THEN
    ALTER TABLE hunt_templates ADD CONSTRAINT hunt_templates_submitted_version_fkey
      FOREIGN KEY (id, submitted_version)
      REFERENCES hunt_template_versions (template_id, version)
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS hunts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  created_by_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (
    status IN ('draft', 'published', 'active', 'paused', 'cancelled', 'finished')
  ),
  country TEXT,
  region TEXT,
  city TEXT,
  start_date DATE,
  start_time TIME,
  timezone TEXT,
  duration_minutes INTEGER CHECK (duration_minutes IS NULL OR duration_minutes >= 1),
  invitation_enabled BOOLEAN NOT NULL DEFAULT true,
  capacity INTEGER CHECK (capacity IS NULL OR capacity >= 1),
  contact_name TEXT,
  template_key TEXT,
  template_version INTEGER CHECK (template_version IS NULL OR template_version >= 1),
  -- Immutable Hunt-time snapshot; existing Hunts do not follow later Template versions.
  template_snapshot JSONB,
  hunt_format TEXT CHECK (hunt_format IS NULL OR hunt_format IN ('solo', 'team')),
  team_size INTEGER CHECK (team_size IS NULL OR team_size > 0),
  CONSTRAINT hunts_solo_team_size_check CHECK (hunt_format IS DISTINCT FROM 'solo' OR team_size IS NULL),
  access_mode TEXT CHECK (access_mode IS NULL OR access_mode IN ('invitation_only')),
  difficulty TEXT CHECK (difficulty IS NULL OR difficulty IN ('easy')),
  checkpoint_order TEXT CHECK (checkpoint_order IS NULL OR checkpoint_order IN ('recommended')),
  access_code TEXT UNIQUE CHECK (access_code IS NULL OR access_code ~ '^[A-HJ-NP-Z2-9]{8}$'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS hunt_participants (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hunt_id UUID NOT NULL REFERENCES hunts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (hunt_id, user_id),
  UNIQUE (hunt_id, id)
);

CREATE TABLE IF NOT EXISTS teams (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hunt_id UUID NOT NULL REFERENCES hunts(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (hunt_id, name),
  UNIQUE (hunt_id, id)
);

-- hunt_id lets composite foreign keys guarantee that both referenced records share one Hunt.
CREATE TABLE IF NOT EXISTS team_members (
  hunt_id UUID NOT NULL,
  team_id UUID NOT NULL,
  hunt_participant_id UUID NOT NULL,
  joined_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, hunt_participant_id),
  UNIQUE (hunt_id, hunt_participant_id),
  FOREIGN KEY (hunt_id, team_id) REFERENCES teams(hunt_id, id) ON DELETE CASCADE,
  FOREIGN KEY (hunt_id, hunt_participant_id)
    REFERENCES hunt_participants(hunt_id, id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS hunt_roles (
  hunt_id UUID NOT NULL REFERENCES hunts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('organizer', 'supervisor')),
  UNIQUE (hunt_id, user_id, role)
);

CREATE TABLE IF NOT EXISTS hunt_leaderboard_rewards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hunt_id UUID NOT NULL REFERENCES hunts(id) ON DELETE CASCADE,
  place INTEGER NOT NULL CHECK (place BETWEEN 1 AND 50),
  provider TEXT NOT NULL CHECK (provider IN ('organizer', 'tedix_inventory')),
  kind TEXT NOT NULL CHECK (kind IN ('physical', 'virtual')),
  category TEXT CHECK (category IS NULL OR category IN (
    'achievement', 'digital_certificate', 'profile_badge',
    'hunt_passport_collectible', 'partner_digital_benefit'
  )),
  name TEXT,
  description TEXT,
  quantity INTEGER NOT NULL CHECK (quantity >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (hunt_id, place),
  CHECK (provider <> 'organizer' OR (name IS NOT NULL AND btrim(name) <> '')),
  CHECK (provider <> 'tedix_inventory' OR kind <> 'virtual' OR category IS NOT NULL),
  CHECK (provider <> 'tedix_inventory' OR kind <> 'physical' OR
         (category IS NULL AND name IS NULL AND description IS NULL))
);

CREATE TABLE IF NOT EXISTS hunt_special_awards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hunt_id UUID NOT NULL REFERENCES hunts(id) ON DELETE CASCADE,
  definition_key TEXT NOT NULL,
  provider TEXT NOT NULL CHECK (provider IN ('organizer', 'tedix_inventory')),
  kind TEXT NOT NULL CHECK (kind IN ('physical', 'virtual')),
  category TEXT CHECK (category IS NULL OR category IN (
    'achievement', 'digital_certificate', 'profile_badge',
    'hunt_passport_collectible', 'partner_digital_benefit'
  )),
  name TEXT,
  description TEXT,
  quantity INTEGER NOT NULL CHECK (quantity >= 1),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (hunt_id, definition_key),
  CHECK (provider <> 'organizer' OR (name IS NOT NULL AND btrim(name) <> '')),
  CHECK (provider <> 'tedix_inventory' OR kind <> 'virtual' OR category IS NOT NULL),
  CHECK (provider <> 'tedix_inventory' OR kind <> 'physical' OR
         (category IS NULL AND name IS NULL AND description IS NULL))
);

CREATE TABLE IF NOT EXISTS refresh_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_organization_members_user_id ON organization_members(user_id);

-- Minimal independent Admin review history; existing approvals are not backfilled.
CREATE TABLE IF NOT EXISTS hunt_template_reviews (
  template_id UUID NOT NULL,
  version INTEGER NOT NULL,
  reviewer_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  decision TEXT NOT NULL CHECK (decision IN ('approved', 'changes_requested')),
  decided_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (template_id, version),
  FOREIGN KEY (template_id, version)
    REFERENCES hunt_template_versions(template_id, version) ON DELETE RESTRICT
);
CREATE INDEX IF NOT EXISTS hunt_template_reviews_reviewer_idx ON hunt_template_reviews(reviewer_user_id);

-- F7/C1 category and exact provenance foundation; no classified selection activation.
-- Additive only: NULL remains unclassified, including shipped Signal/starters.
ALTER TABLE hunt_templates
  ADD COLUMN category TEXT CHECK (category IN ('universal', 'local')),
  ADD COLUMN source_template_id UUID,
  ADD COLUMN source_version INTEGER,
  ADD COLUMN source_creator_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  ADD COLUMN source_review_decision TEXT,
  ADD CONSTRAINT hunt_templates_classified_owner_check CHECK (
    category IS NULL OR (origin = 'creator' AND created_by_user_id IS NOT NULL)
  ),
  ADD CONSTRAINT hunt_templates_source_check CHECK (
    (source_template_id IS NULL AND source_version IS NULL AND
     source_creator_user_id IS NULL AND source_review_decision IS NULL)
    OR
    (category IS NOT NULL AND category = 'local' AND
     source_template_id IS NOT NULL AND source_template_id <> id AND
     source_version IS NOT NULL AND source_version >= 1 AND
     source_creator_user_id IS NOT NULL AND source_review_decision IS NOT NULL AND
     source_review_decision = 'approved')
  );
ALTER TABLE hunt_template_versions
  ADD COLUMN category TEXT CHECK (category IN ('universal', 'local'));
ALTER TABLE hunt_template_reviews
  ADD CONSTRAINT hunt_template_reviews_exact_decision_key UNIQUE (template_id, version, decision);
ALTER TABLE hunt_templates
  ADD CONSTRAINT hunt_templates_source_version_fkey
    FOREIGN KEY (source_template_id, source_version)
    REFERENCES hunt_template_versions(template_id, version) ON DELETE RESTRICT,
  ADD CONSTRAINT hunt_templates_source_review_fkey
    FOREIGN KEY (source_template_id, source_version, source_review_decision)
    REFERENCES hunt_template_reviews(template_id, version, decision) ON DELETE RESTRICT;
CREATE INDEX hunt_templates_source_idx ON hunt_templates(source_template_id, source_version)
  WHERE source_template_id IS NOT NULL;

CREATE FUNCTION enforce_template_identity_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE source hunt_templates%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.category IS DISTINCT FROM OLD.category OR
       ROW(NEW.source_template_id, NEW.source_version, NEW.source_creator_user_id, NEW.source_review_decision)
         IS DISTINCT FROM
       ROW(OLD.source_template_id, OLD.source_version, OLD.source_creator_user_id, OLD.source_review_decision) OR
       (OLD.category IS NOT NULL AND
        ROW(NEW.id, NEW.key, NEW.origin, NEW.created_by_user_id) IS DISTINCT FROM
        ROW(OLD.id, OLD.key, OLD.origin, OLD.created_by_user_id)) THEN
      RAISE EXCEPTION 'Template category, classified ownership and source binding are immutable' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.source_template_id IS NOT NULL THEN
    SELECT * INTO source FROM hunt_templates WHERE id = NEW.source_template_id FOR SHARE;
    IF NOT FOUND OR source.category IS DISTINCT FROM 'universal' OR
       source.created_by_user_id IS DISTINCT FROM NEW.source_creator_user_id THEN
      RAISE EXCEPTION 'Local source must bind an exact Universal and its original Creator' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER hunt_templates_identity_binding
  BEFORE INSERT OR UPDATE ON hunt_templates
  FOR EACH ROW EXECUTE FUNCTION enforce_template_identity_binding();

CREATE FUNCTION enforce_template_version_binding() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE identity_row hunt_templates%ROWTYPE;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.category IS NOT NULL OR
       ROW(NEW.category, NEW.template_id) IS DISTINCT FROM ROW(OLD.category, OLD.template_id) THEN
      RAISE EXCEPTION 'Template version classification and classified snapshots are immutable' USING ERRCODE = '23514';
    END IF;
  END IF;
  SELECT * INTO identity_row FROM hunt_templates WHERE id = NEW.template_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Template identity does not exist' USING ERRCODE = '23503';
  END IF;
  IF NEW.category IS DISTINCT FROM identity_row.category OR
     (NEW.category IS NOT NULL AND
      ROW(NEW.origin, NEW.created_by_user_id) IS DISTINCT FROM
      ROW(identity_row.origin, identity_row.created_by_user_id)) THEN
    RAISE EXCEPTION 'Template version must match identity category and classified owner' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER hunt_template_versions_identity_binding
  BEFORE INSERT OR UPDATE ON hunt_template_versions
  FOR EACH ROW EXECUTE FUNCTION enforce_template_version_binding();

-- F7/C5 publication authority.
-- A candidate's lifecycle is independent of the last approved Universal artifact.
ALTER TABLE hunt_templates
  ADD COLUMN published_version INTEGER,
  ADD CONSTRAINT hunt_templates_published_category_check CHECK (
    published_version IS NULL OR (category IS NOT NULL AND category = 'universal' AND origin = 'creator')
  ),
  ADD CONSTRAINT hunt_templates_published_version_fkey
    FOREIGN KEY (id, published_version)
    REFERENCES hunt_template_versions(template_id, version) ON DELETE RESTRICT;

-- Preserve exactly the products visible under C3/C4, without inventing approval evidence.
UPDATE hunt_templates t SET published_version = t.submitted_version
WHERE t.category = 'universal' AND t.origin = 'creator' AND t.status = 'approved'
  AND EXISTS (SELECT 1 FROM hunt_template_reviews r
    WHERE r.template_id = t.id AND r.version = t.submitted_version
      AND r.decision = 'approved' AND r.reviewer_user_id <> t.created_by_user_id);

CREATE FUNCTION enforce_template_publication() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND OLD.published_version IS NOT NULL AND NEW.published_version IS NULL THEN
    RAISE EXCEPTION 'Publication cannot be withdrawn by candidate authoring' USING ERRCODE = '23514';
  END IF;
  IF NEW.published_version IS NOT NULL AND
     (TG_OP = 'INSERT' OR NEW.published_version IS DISTINCT FROM OLD.published_version) AND NOT EXISTS (
    SELECT 1 FROM hunt_templates t JOIN hunt_template_reviews r
      ON r.template_id = t.id AND r.version = t.published_version
    WHERE t.id = NEW.id AND t.status = 'approved' AND t.submitted_version = t.published_version
      AND r.decision = 'approved' AND r.reviewer_user_id <> t.created_by_user_id
  ) THEN
    RAISE EXCEPTION 'Publication requires exact independent approval' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;
-- Deferred because approval updates the pin and inserts its review in one transaction.
CREATE CONSTRAINT TRIGGER hunt_templates_publication_evidence
  AFTER INSERT OR UPDATE ON hunt_templates DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_template_publication();

CREATE FUNCTION preserve_classified_template_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM hunt_templates WHERE id = OLD.template_id AND category IS NOT NULL) THEN
    RAISE EXCEPTION 'Classified review history is immutable' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER hunt_template_reviews_immutable_classified
  BEFORE UPDATE OR DELETE ON hunt_template_reviews
  FOR EACH ROW EXECUTE FUNCTION preserve_classified_template_review();

-- Initial reviewed reference: RO / Romania. No locality import.
-- Country codes: assigned ISO 3166-1 alpha-2 plus GeoNames XK / Kosovo.
CREATE TABLE countries (
  code TEXT PRIMARY KEY CHECK (code IN (
    'AD', 'AE', 'AF', 'AG', 'AI', 'AL', 'AM', 'AO', 'AQ', 'AR', 'AS', 'AT', 'AU', 'AW', 'AX',
    'AZ', 'BA', 'BB', 'BD', 'BE', 'BF', 'BG', 'BH', 'BI', 'BJ', 'BL', 'BM', 'BN', 'BO', 'BQ',
    'BR', 'BS', 'BT', 'BV', 'BW', 'BY', 'BZ', 'CA', 'CC', 'CD', 'CF', 'CG', 'CH', 'CI', 'CK',
    'CL', 'CM', 'CN', 'CO', 'CR', 'CU', 'CV', 'CW', 'CX', 'CY', 'CZ', 'DE', 'DJ', 'DK', 'DM',
    'DO', 'DZ', 'EC', 'EE', 'EG', 'EH', 'ER', 'ES', 'ET', 'FI', 'FJ', 'FK', 'FM', 'FO', 'FR',
    'GA', 'GB', 'GD', 'GE', 'GF', 'GG', 'GH', 'GI', 'GL', 'GM', 'GN', 'GP', 'GQ', 'GR', 'GS',
    'GT', 'GU', 'GW', 'GY', 'HK', 'HM', 'HN', 'HR', 'HT', 'HU', 'ID', 'IE', 'IL', 'IM', 'IN',
    'IO', 'IQ', 'IR', 'IS', 'IT', 'JE', 'JM', 'JO', 'JP', 'KE', 'KG', 'KH', 'KI', 'KM', 'KN',
    'KP', 'KR', 'KW', 'KY', 'KZ', 'LA', 'LB', 'LC', 'LI', 'LK', 'LR', 'LS', 'LT', 'LU', 'LV',
    'LY', 'MA', 'MC', 'MD', 'ME', 'MF', 'MG', 'MH', 'MK', 'ML', 'MM', 'MN', 'MO', 'MP', 'MQ',
    'MR', 'MS', 'MT', 'MU', 'MV', 'MW', 'MX', 'MY', 'MZ', 'NA', 'NC', 'NE', 'NF', 'NG', 'NI',
    'NL', 'NO', 'NP', 'NR', 'NU', 'NZ', 'OM', 'PA', 'PE', 'PF', 'PG', 'PH', 'PK', 'PL', 'PM',
    'PN', 'PR', 'PS', 'PT', 'PW', 'PY', 'QA', 'RE', 'RO', 'RS', 'RU', 'RW', 'SA', 'SB', 'SC',
    'SD', 'SE', 'SG', 'SH', 'SI', 'SJ', 'SK', 'SL', 'SM', 'SN', 'SO', 'SR', 'SS', 'ST', 'SV',
    'SX', 'SY', 'SZ', 'TC', 'TD', 'TF', 'TG', 'TH', 'TJ', 'TK', 'TL', 'TM', 'TN', 'TO', 'TR',
    'TT', 'TV', 'TW', 'TZ', 'UA', 'UG', 'UM', 'US', 'UY', 'UZ', 'VA', 'VC', 'VE', 'VG', 'VI',
    'VN', 'VU', 'WF', 'WS', 'XK', 'YE', 'YT', 'ZA', 'ZM', 'ZW'
  )),
  display_name TEXT NOT NULL CHECK ((length(display_name) BETWEEN 1 AND 100 AND btrim(display_name) <> ''))
);
INSERT INTO countries (code, display_name) VALUES ('RO', 'Romania');

CREATE TABLE localities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  country_code TEXT NOT NULL REFERENCES countries(code) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK ((length(name) BETWEEN 1 AND 200 AND btrim(name) <> '')),
  administrative_context TEXT NOT NULL CHECK ((length(administrative_context) BETWEEN 1 AND 200 AND btrim(administrative_context) <> '')),
  latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  active BOOLEAN NOT NULL DEFAULT TRUE,
  provider TEXT CHECK ((length(provider) BETWEEN 1 AND 100 AND btrim(provider) <> '')),
  provider_id TEXT CHECK ((length(provider_id) BETWEEN 1 AND 500 AND btrim(provider_id) <> '')),
  provenance TEXT NOT NULL CHECK ((length(provenance) BETWEEN 1 AND 2000 AND btrim(provenance) <> '')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CONSTRAINT localities_provider_pair_check CHECK ((provider IS NULL) = (provider_id IS NULL)),
  CONSTRAINT localities_provider_identity_key UNIQUE (provider, provider_id)
);
CREATE INDEX localities_country_name_idx ON localities (country_code, lower(name), id) WHERE active;
-- Supports country FK checks even when all of its localities are inactive.
CREATE INDEX localities_country_idx ON localities (country_code);


CREATE TABLE locality_proposals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  creator_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  country_code TEXT NOT NULL REFERENCES countries(code) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 200),
  administrative_context TEXT NOT NULL CHECK (length(btrim(administrative_context)) BETWEEN 1 AND 200),
  latitude DOUBLE PRECISION NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude DOUBLE PRECISION NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  explanation TEXT NOT NULL CHECK (length(btrim(explanation)) BETWEEN 20 AND 1000 AND explanation !~* 'mapbox'),
  evidence_reference TEXT NOT NULL CHECK (length(btrim(evidence_reference)) BETWEEN 20 AND 1000 AND evidence_reference !~* 'mapbox'),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
  reviewer_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  decision_reason TEXT CHECK (length(btrim(decision_reason)) BETWEEN 10 AND 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  decided_at TIMESTAMPTZ,
  locality_id UUID REFERENCES localities(id) ON DELETE RESTRICT,
  CHECK (reviewer_user_id IS NULL OR reviewer_user_id <> creator_user_id),
  CHECK (
    (status = 'pending' AND reviewer_user_id IS NULL AND decision_reason IS NULL AND decided_at IS NULL AND locality_id IS NULL)
    OR (status IN ('approved','rejected') AND reviewer_user_id IS NOT NULL AND decision_reason IS NOT NULL AND decided_at IS NOT NULL
      AND decided_at >= created_at AND ((status = 'approved') = (locality_id IS NOT NULL)))
  )
);
CREATE INDEX locality_proposals_creator_idx ON locality_proposals (creator_user_id, created_at, id);
CREATE INDEX locality_proposals_pending_idx ON locality_proposals (created_at, id) WHERE status = 'pending';

-- Submitted facts and terminal decisions are permanent; corrections use a new proposal.
CREATE FUNCTION protect_locality_proposal_history() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Locality proposal history cannot be deleted' USING ERRCODE = '23514';
  END IF;
  IF OLD.status <> 'pending' OR NEW.status = 'pending' OR
    (to_jsonb(NEW) - ARRAY['status','reviewer_user_id','decision_reason','decided_at','locality_id'])
      IS DISTINCT FROM
    (to_jsonb(OLD) - ARRAY['status','reviewer_user_id','decision_reason','decided_at','locality_id']) THEN
    RAISE EXCEPTION 'Locality proposal history is immutable' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER locality_proposals_history BEFORE UPDATE OR DELETE ON locality_proposals
  FOR EACH ROW EXECUTE FUNCTION protect_locality_proposal_history();

-- Binding is version metadata. Existing rows remain an unbound NULL pair.
ALTER TABLE hunt_template_versions
  ADD COLUMN locality_id UUID REFERENCES localities(id) ON DELETE RESTRICT,
  ADD COLUMN locality_snapshot JSONB,
  ADD CONSTRAINT hunt_template_versions_locality_pair_check CHECK (
    (locality_id IS NULL AND locality_snapshot IS NULL) OR
    (locality_id IS NOT NULL AND locality_snapshot IS NOT NULL AND category IS NOT NULL AND category = 'local')
  ),
  ADD CONSTRAINT hunt_template_versions_locality_snapshot_check CHECK (
    locality_snapshot IS NULL OR COALESCE((
      jsonb_typeof(locality_snapshot) = 'object'
      AND locality_snapshot ?& ARRAY['id','countryCode','countryDisplayName','name','administrativeContext','latitude','longitude']
      AND locality_snapshot - ARRAY['id','countryCode','countryDisplayName','name','administrativeContext','latitude','longitude'] = '{}'::jsonb
      AND jsonb_typeof(locality_snapshot->'id') = 'string'
      AND locality_snapshot->>'id' = locality_id::text
      AND jsonb_typeof(locality_snapshot->'countryCode') = 'string'
      AND locality_snapshot->>'countryCode' ~ '^[A-Z]{2}$'
      AND jsonb_typeof(locality_snapshot->'countryDisplayName') = 'string'
      AND length(locality_snapshot->>'countryDisplayName') BETWEEN 1 AND 100
      AND btrim(locality_snapshot->>'countryDisplayName') <> ''
      AND jsonb_typeof(locality_snapshot->'name') = 'string'
      AND length(locality_snapshot->>'name') BETWEEN 1 AND 200
      AND btrim(locality_snapshot->>'name') <> ''
      AND jsonb_typeof(locality_snapshot->'administrativeContext') = 'string'
      AND length(locality_snapshot->>'administrativeContext') BETWEEN 1 AND 200
      AND btrim(locality_snapshot->>'administrativeContext') <> ''
      AND CASE WHEN jsonb_typeof(locality_snapshot->'latitude') = 'number'
        THEN (locality_snapshot->>'latitude')::numeric BETWEEN -90 AND 90 ELSE FALSE END
      AND CASE WHEN jsonb_typeof(locality_snapshot->'longitude') = 'number'
        THEN (locality_snapshot->>'longitude')::numeric BETWEEN -180 AND 180 ELSE FALSE END
    ), FALSE)
  );
-- The existing identity-binding trigger rejects every classified UPDATE, even drafts.
-- Its owner/category checks and existing protected/unused-draft deletion rules are retained.


-- Additive: historical authority is captured only by a locked replacement operation.
ALTER TABLE hunt_templates
  ADD COLUMN local_approved_version INTEGER,
  ADD COLUMN local_suspended_at TIMESTAMPTZ,
  ADD COLUMN local_suspended_by_user_id UUID REFERENCES users(id) ON DELETE RESTRICT,
  ADD COLUMN local_suspension_reason TEXT,
  ADD COLUMN local_suspended_version INTEGER,
  ADD CONSTRAINT hunt_templates_local_category_check CHECK (
    (local_approved_version IS NULL AND local_suspended_at IS NULL) OR
    (category IS NOT NULL AND category = 'local' AND origin = 'creator')
  ),
  ADD CONSTRAINT hunt_templates_local_suspension_check CHECK (
    (local_suspended_at IS NULL AND local_suspended_by_user_id IS NULL
      AND local_suspension_reason IS NULL AND local_suspended_version IS NULL) OR
    (local_suspended_at IS NOT NULL AND local_suspended_by_user_id IS NOT NULL
      AND local_suspension_reason IS NOT NULL AND local_suspended_version IS NOT NULL
      AND length(local_suspension_reason) BETWEEN 1 AND 1000
      AND btrim(local_suspension_reason) <> '')
  ),
  ADD CONSTRAINT hunt_templates_local_approved_version_fkey
    FOREIGN KEY (id, local_approved_version)
    REFERENCES hunt_template_versions(template_id, version) ON DELETE RESTRICT,
  ADD CONSTRAINT hunt_templates_local_suspended_version_fkey
    FOREIGN KEY (id, local_suspended_version)
    REFERENCES hunt_template_versions(template_id, version) ON DELETE RESTRICT;

CREATE FUNCTION protect_local_template_authority() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE authority INTEGER;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.local_approved_version IS NOT NULL OR OLD.local_suspended_at IS NOT NULL
      OR (OLD.category='local' AND OLD.status='approved') THEN
      RAISE EXCEPTION 'Retained Local authority cannot be deleted' USING ERRCODE = '23514';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.local_approved_version IS NOT NULL OR NEW.local_suspended_at IS NOT NULL
      OR (NEW.category='local' AND NEW.status='approved') THEN
      RAISE EXCEPTION 'Local authority requires an existing candidate' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.local_approved_version IS NOT NULL AND
     (NEW.local_approved_version IS NULL OR NEW.local_approved_version < OLD.local_approved_version) THEN
    RAISE EXCEPTION 'Local approval cannot be cleared or regressed' USING ERRCODE = '23514';
  END IF;
  IF OLD.local_suspended_at IS NOT NULL AND
    ROW(NEW.local_suspended_at,NEW.local_suspended_by_user_id,NEW.local_suspension_reason,NEW.local_suspended_version)
      IS DISTINCT FROM
    ROW(OLD.local_suspended_at,OLD.local_suspended_by_user_id,OLD.local_suspension_reason,OLD.local_suspended_version) THEN
    RAISE EXCEPTION 'Local suspension is immutable' USING ERRCODE = '23514';
  END IF;
  IF NEW.local_suspended_at IS NOT NULL AND OLD.local_suspended_at IS NULL THEN
    authority := COALESCE(OLD.local_approved_version,
      CASE WHEN OLD.status = 'approved' THEN OLD.submitted_version END);
    IF authority IS NULL OR NEW.local_suspended_version IS DISTINCT FROM authority
      OR NEW.local_suspended_at IS DISTINCT FROM transaction_timestamp()
      OR NOT EXISTS (SELECT 1 FROM hunt_template_versions WHERE template_id=OLD.id AND version=authority)
      OR NOT EXISTS (SELECT 1 FROM users u JOIN user_roles ur ON ur.user_id=u.id
        WHERE u.id=NEW.local_suspended_by_user_id AND ur.role='admin'
          AND u.account_status='active' AND NOT u.is_guest) THEN
      RAISE EXCEPTION 'Suspension requires exact authority and active Admin' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.local_approved_version IS DISTINCT FROM OLD.local_approved_version THEN
    IF NOT (
      (OLD.status='submitted' AND NEW.status='approved'
        AND OLD.submitted_version=NEW.local_approved_version
        AND NEW.submitted_version=OLD.submitted_version
        AND NOT EXISTS (SELECT 1 FROM hunt_template_reviews r
          WHERE r.template_id=OLD.id AND r.version=NEW.local_approved_version))
      OR
      (OLD.local_approved_version IS NULL AND OLD.status='approved'
        AND OLD.submitted_version=NEW.local_approved_version
        AND NEW.status=OLD.status AND NEW.submitted_version=OLD.submitted_version
        AND EXISTS (SELECT 1 FROM hunt_template_reviews r
          WHERE r.template_id=OLD.id AND r.version=OLD.submitted_version
            AND r.decision='approved' AND r.reviewer_user_id<>OLD.created_by_user_id))
    ) THEN
      RAISE EXCEPTION 'Local pointer requires exact approval or pre-existing compatibility capture' USING ERRCODE = '23514';
    END IF;
  END IF;
  IF NEW.category='local' AND NEW.status='approved'
    AND (NEW.local_approved_version IS NOT NULL OR OLD.status<>'approved')
    AND NEW.local_approved_version IS DISTINCT FROM NEW.submitted_version THEN
    RAISE EXCEPTION 'New Local approval must establish exact authority' USING ERRCODE = '23514';
  END IF;
  -- Evidence-less historical pins must survive every authoring operation.
  IF OLD.category='local' AND OLD.status='approved' AND OLD.local_approved_version IS NULL
    AND NEW.local_approved_version IS NULL
    AND ROW(NEW.status,NEW.submitted_version) IS DISTINCT FROM ROW(OLD.status,OLD.submitted_version) THEN
    RAISE EXCEPTION 'Historical Local authority requires evidence before revision' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER hunt_templates_local_authority_protection
  BEFORE INSERT OR UPDATE OR DELETE ON hunt_templates
  FOR EACH ROW EXECUTE FUNCTION protect_local_template_authority();

-- Approved Local evidence can only be inserted for an approval already in progress.
-- The identity guard requires NO prior decision before a normal promotion. Together,
-- these rules make historical evidence pre-existing without inspecting xmin/txids:
-- historical NULL-pointer approvals cannot acquire new approved reviews, and a new
-- approval cannot first insert a review and subsequently relabel it as compatibility.
CREATE FUNCTION bind_local_approval_review() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE identity_row hunt_templates%ROWTYPE;
BEGIN
  IF NEW.decision<>'approved' THEN RETURN NEW; END IF;
  SELECT * INTO identity_row FROM hunt_templates WHERE id=NEW.template_id AND category='local' FOR UPDATE;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF (identity_row.status<>'approved'
      OR identity_row.local_approved_version IS DISTINCT FROM NEW.version
      OR identity_row.submitted_version IS DISTINCT FROM NEW.version) THEN
    RAISE EXCEPTION 'Local approved evidence requires an exact approval in progress' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER hunt_template_reviews_local_approval_binding
  BEFORE INSERT ON hunt_template_reviews
  FOR EACH ROW EXECUTE FUNCTION bind_local_approval_review();

CREATE FUNCTION enforce_local_template_approval() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE final_identity hunt_templates%ROWTYPE;
BEGIN
  -- A queued event's NEW is an intermediate row. Always reload the final identity,
  -- including on pointer-unchanged events; compatibility never bypasses this check.
  SELECT * INTO final_identity FROM hunt_templates WHERE id=NEW.id;
  IF NOT FOUND OR final_identity.category IS DISTINCT FROM 'local' THEN RETURN NULL; END IF;
  IF final_identity.local_approved_version IS NOT NULL THEN
    IF NOT EXISTS (SELECT 1 FROM hunt_template_reviews r
      WHERE r.template_id=final_identity.id AND r.version=final_identity.local_approved_version
        AND r.decision='approved' AND r.reviewer_user_id<>final_identity.created_by_user_id)
      OR (final_identity.status='approved'
        AND final_identity.submitted_version IS DISTINCT FROM final_identity.local_approved_version) THEN
      RAISE EXCEPTION 'Final Local authority requires exact independent approval and a coherent candidate' USING ERRCODE = '23514';
    END IF;
  END IF;

  -- Only a NEW approval needs a currently active Admin and the exact approved
  -- candidate at commit. Retained/historical evidence survives reviewer retirement
  -- and candidate drafting, submission or request-changes as before.
  IF TG_OP='UPDATE' AND NEW.local_approved_version IS DISTINCT FROM OLD.local_approved_version
    AND OLD.status='submitted' THEN
    IF final_identity.local_approved_version IS DISTINCT FROM NEW.local_approved_version
      OR final_identity.status<>'approved'
      OR final_identity.submitted_version IS DISTINCT FROM NEW.local_approved_version
      OR NOT EXISTS (SELECT 1 FROM hunt_template_reviews r
        JOIN users u ON u.id=r.reviewer_user_id JOIN user_roles ur ON ur.user_id=u.id
        WHERE r.template_id=final_identity.id AND r.version=NEW.local_approved_version
          AND r.decision='approved' AND r.reviewer_user_id<>final_identity.created_by_user_id
          AND ur.role='admin' AND u.account_status='active' AND NOT u.is_guest) THEN
      RAISE EXCEPTION 'New Local approval requires final exact candidate and active independent Admin evidence' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER hunt_templates_local_approval_evidence
  AFTER INSERT OR UPDATE ON hunt_templates DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION enforce_local_template_approval();

-- C7 additive immutable Hunt source tuple.
ALTER TABLE hunts
 ADD COLUMN template_id UUID,
 ADD COLUMN template_locality_id UUID REFERENCES localities(id) ON DELETE RESTRICT,
 ADD COLUMN template_locality_snapshot JSONB,
 ADD CONSTRAINT hunts_local_source_pair_check CHECK (
  (template_id IS NULL AND template_locality_id IS NULL AND template_locality_snapshot IS NULL) OR
  (template_id IS NOT NULL AND template_key IS NOT NULL AND template_version IS NOT NULL
    AND template_snapshot IS NOT NULL AND template_locality_id IS NOT NULL AND template_locality_snapshot IS NOT NULL)
 ),
 ADD CONSTRAINT hunts_template_source_fkey FOREIGN KEY (template_id,template_version)
  REFERENCES hunt_template_versions(template_id,version) ON DELETE RESTRICT;

CREATE FUNCTION protect_hunt_local_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' THEN
  IF ROW(NEW.template_id,NEW.template_key,NEW.template_version,NEW.template_snapshot,NEW.template_locality_id,NEW.template_locality_snapshot)
   IS NOT DISTINCT FROM
   ROW(OLD.template_id,OLD.template_key,OLD.template_version,OLD.template_snapshot,OLD.template_locality_id,OLD.template_locality_snapshot) THEN RETURN NEW; END IF;
  IF OLD.template_id IS NOT NULL AND (NEW.template_id IS NULL OR OLD.status<>'draft') THEN
   RAISE EXCEPTION 'Local Hunt source cannot be cleared or changed after draft' USING ERRCODE='23514';
  END IF;
 END IF;
 IF NEW.template_id IS NOT NULL AND NOT EXISTS (
  SELECT 1 FROM hunt_template_versions v JOIN hunt_templates t ON t.id=v.template_id
  WHERE v.template_id=NEW.template_id AND v.version=NEW.template_version
   AND t.key=NEW.template_key AND t.origin='creator' AND t.category='local'
   AND v.origin=t.origin AND v.category=t.category AND v.created_by_user_id=t.created_by_user_id
   AND v.content=NEW.template_snapshot AND v.locality_id=NEW.template_locality_id
   AND v.locality_snapshot=NEW.template_locality_snapshot
 ) THEN
  RAISE EXCEPTION 'Local Hunt source must equal one complete immutable artifact' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$$;
CREATE TRIGGER hunts_local_source_protection BEFORE INSERT OR UPDATE ON hunts
 FOR EACH ROW EXECUTE FUNCTION protect_hunt_local_source();

-- 029: template-owned custom exercise snapshots (no content migration).

CREATE FUNCTION protect_template_custom_exercises() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  template_key text;
  checkpoint jsonb;
  slot record;
  instance_ids text[] := ARRAY[]::text[];
  has_custom boolean;
BEGIN
  IF TG_OP = 'UPDATE' AND EXISTS (
    SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(OLD.content->'checkpoints')='array'
      THEN OLD.content->'checkpoints' ELSE '[]'::jsonb END) c WHERE c ? 'customExercises'
  ) THEN
    RAISE EXCEPTION 'Custom exercise version snapshots are immutable' USING ERRCODE='23514';
  END IF;
  SELECT EXISTS (
    SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.content->'checkpoints')='array'
      THEN NEW.content->'checkpoints' ELSE '[]'::jsonb END) c WHERE c ? 'customExercises'
  ) INTO has_custom;
  IF NOT has_custom THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' THEN
    RAISE EXCEPTION 'Custom exercises require a new immutable version' USING ERRCODE='23514';
  END IF;
  SELECT key INTO template_key FROM hunt_templates WHERE id=NEW.template_id FOR SHARE;
  IF NEW.content->>'key' IS DISTINCT FROM template_key
    OR NEW.content->'version' IS DISTINCT FROM to_jsonb(NEW.version) THEN
    RAISE EXCEPTION 'Custom content must belong to this Template version' USING ERRCODE='23514';
  END IF;
  FOR checkpoint IN SELECT value FROM jsonb_array_elements(NEW.content->'checkpoints') LOOP
    IF NOT (checkpoint ? 'customExercises') THEN CONTINUE; END IF;
    IF jsonb_typeof(checkpoint->'customExercises') IS DISTINCT FROM 'object'
      OR checkpoint->'customExercises' = '{}'::jsonb THEN
      RAISE EXCEPTION 'Invalid custom exercise slots' USING ERRCODE='23514';
    END IF;
    FOR slot IN SELECT * FROM jsonb_each(checkpoint->'customExercises') LOOP
      IF slot.key NOT IN ('personal','team')
        OR slot.value->>'classification' IS DISTINCT FROM slot.key
        OR slot.value->'schemaVersion' IS DISTINCT FROM '1'::jsonb
        OR slot.value->'owner' IS DISTINCT FROM jsonb_build_object('templateKey',template_key,'version',NEW.version)
        OR COALESCE(slot.value->>'id','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
        OR slot.value->>'id' = ANY(instance_ids) THEN
        RAISE EXCEPTION 'Custom instance ownership, identity or classification mismatch' USING ERRCODE='23514';
      END IF;
      instance_ids := array_append(instance_ids,slot.value->>'id');
    END LOOP;
  END LOOP;
  RETURN NEW;
END;
$$;
CREATE TRIGGER hunt_template_versions_custom_exercises BEFORE INSERT OR UPDATE ON hunt_template_versions
  FOR EACH ROW EXECUTE FUNCTION protect_template_custom_exercises();

CREATE FUNCTION protect_custom_template_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF ROW(NEW.id,NEW.key,NEW.origin,NEW.created_by_user_id) IS DISTINCT FROM
     ROW(OLD.id,OLD.key,OLD.origin,OLD.created_by_user_id) AND EXISTS (
    SELECT 1 FROM hunt_template_versions v,
      LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(v.content->'checkpoints')='array'
        THEN v.content->'checkpoints' ELSE '[]'::jsonb END) c
    WHERE v.template_id=OLD.id AND c ? 'customExercises'
  ) THEN
    RAISE EXCEPTION 'Custom Template identity and ownership are immutable' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER hunt_templates_custom_identity BEFORE UPDATE ON hunt_templates
  FOR EACH ROW EXECUTE FUNCTION protect_custom_template_identity();

-- Migration 030: Participant checkpoint access foundation.

ALTER TABLE hunt_participants ADD COLUMN access_snapshot_digest TEXT
  CHECK (access_snapshot_digest IS NULL OR access_snapshot_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE hunt_participants ADD CONSTRAINT hunt_participants_access_scope_key UNIQUE(hunt_id,id,access_snapshot_digest);
CREATE TABLE hunt_checkpoint_identities (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hunt_id UUID NOT NULL REFERENCES hunts(id) ON DELETE CASCADE,
  snapshot_digest TEXT NOT NULL CHECK(snapshot_digest ~ '^[0-9a-f]{64}$'),
  ordinal INTEGER NOT NULL CHECK(ordinal BETWEEN 1 AND 101),
  kind TEXT NOT NULL CHECK(kind IN ('regular','finish')),
  UNIQUE(hunt_id,ordinal),
  UNIQUE(hunt_id,id,snapshot_digest)
);
CREATE TABLE participant_checkpoint_access (
  hunt_id UUID NOT NULL,
  participant_id UUID NOT NULL,
  checkpoint_id UUID NOT NULL,
  snapshot_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK(state IN ('not_yet_accessible','eligible_for_proximity','proximity_verified')),
  verified_at TIMESTAMPTZ,
  observed_at TIMESTAMPTZ,
  accuracy_meters DOUBLE PRECISION,
  distance_meters DOUBLE PRECISION,
  policy_revision TEXT,
  PRIMARY KEY(participant_id,checkpoint_id),
  FOREIGN KEY(hunt_id,participant_id,snapshot_digest) REFERENCES hunt_participants(hunt_id,id,access_snapshot_digest) ON DELETE CASCADE,
  FOREIGN KEY(hunt_id,checkpoint_id,snapshot_digest) REFERENCES hunt_checkpoint_identities(hunt_id,id,snapshot_digest) ON DELETE CASCADE,
  CHECK ((state = 'proximity_verified' AND verified_at IS NOT NULL AND observed_at IS NOT NULL
    AND accuracy_meters >= 0 AND accuracy_meters < 'Infinity'::float8 AND accuracy_meters IS NOT NULL
    AND distance_meters >= 0 AND distance_meters < 'Infinity'::float8 AND distance_meters IS NOT NULL
    AND policy_revision IS NOT NULL AND length(policy_revision)>0)
    OR (state <> 'proximity_verified' AND verified_at IS NULL AND observed_at IS NULL
      AND accuracy_meters IS NULL AND distance_meters IS NULL AND policy_revision IS NULL))
);
-- No JSON rewrite/backfill: pin the existing Hunt source once any Participant initializes access.
CREATE FUNCTION guard_participant_access_snapshot() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  IF ROW(NEW.template_key,NEW.template_version,NEW.template_snapshot) IS DISTINCT FROM
     ROW(OLD.template_key,OLD.template_version,OLD.template_snapshot)
     AND EXISTS(SELECT 1 FROM hunt_checkpoint_identities WHERE hunt_id=OLD.id) THEN
    RAISE EXCEPTION 'Participant access pins the Hunt snapshot' USING ERRCODE='23514';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER hunts_participant_access_snapshot BEFORE UPDATE ON hunts
  FOR EACH ROW EXECUTE FUNCTION guard_participant_access_snapshot();


-- Null identifies historical snapshots; no UPDATE/backfill of existing Hunts.
ALTER TABLE hunts ADD COLUMN checkpoint_radius_configuration JSONB
 CHECK(checkpoint_radius_configuration IS NULL OR jsonb_typeof(checkpoint_radius_configuration)='object');
CREATE FUNCTION guard_checkpoint_radius_configuration() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
 IF NEW.checkpoint_radius_configuration IS DISTINCT FROM OLD.checkpoint_radius_configuration
 AND (OLD.status <> 'draft' OR EXISTS(SELECT 1 FROM hunt_checkpoint_identities WHERE hunt_id=OLD.id)) THEN
  RAISE EXCEPTION 'Hunt execution radii are frozen' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER hunts_checkpoint_radius_configuration BEFORE UPDATE ON hunts
 FOR EACH ROW EXECUTE FUNCTION guard_checkpoint_radius_configuration();


CREATE TABLE geographic_imports (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 source TEXT NOT NULL CHECK(source='geonames'),
 dataset TEXT NOT NULL, sha256 TEXT NOT NULL CHECK(sha256 ~ '^[a-f0-9]{64}$'),
 attribution TEXT NOT NULL CHECK(attribution='GeoNames (CC BY 4.0)'),
 imported_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE geographic_cities (
 geoname_id BIGINT PRIMARY KEY CHECK(geoname_id>0),
 country_code TEXT NOT NULL REFERENCES countries(code),
 name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 200),
 administrative_context TEXT NOT NULL CHECK(length(administrative_context) BETWEEN 1 AND 200),
 admin1_code TEXT NOT NULL, admin2_code TEXT NOT NULL,
 latitude DOUBLE PRECISION NOT NULL CHECK(latitude BETWEEN -90 AND 90),
 longitude DOUBLE PRECISION NOT NULL CHECK(longitude BETWEEN -180 AND 180),
 population BIGINT NOT NULL CHECK(population>=0),
 source_modified DATE NOT NULL,
 import_id UUID NOT NULL REFERENCES geographic_imports(id),
 locality_id UUID UNIQUE REFERENCES localities(id) ON DELETE RESTRICT,
 reconciled_by UUID, -- immutable actor identifier; no new account-deletion dependency
 reconciliation_reason TEXT,
 reconciled_at TIMESTAMPTZ,
 CHECK((reconciled_by IS NULL AND reconciliation_reason IS NULL AND reconciled_at IS NULL)
  OR (locality_id IS NOT NULL AND reconciled_by IS NOT NULL AND reconciliation_reason IS NOT NULL AND length(btrim(reconciliation_reason)) BETWEEN 1 AND 1000 AND reconciled_at IS NOT NULL)),
 UNIQUE(geoname_id,country_code)
);
CREATE TABLE geographic_city_names (
 geoname_id BIGINT NOT NULL, country_code TEXT NOT NULL,
 normalized_name TEXT COLLATE "C" NOT NULL CHECK(length(normalized_name) BETWEEN 1 AND 300),
 PRIMARY KEY(geoname_id,normalized_name),
 FOREIGN KEY(geoname_id,country_code) REFERENCES geographic_cities(geoname_id,country_code) ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX geographic_city_names_prefix_idx ON geographic_city_names(country_code,normalized_name text_pattern_ops,geoname_id);
CREATE INDEX geographic_cities_country_idx ON geographic_cities(country_code,geoname_id);


-- An old manifest alone is not evidence of a completed import. No readiness backfill.
ALTER TABLE geographic_imports
 ADD COLUMN completed_at TIMESTAMPTZ,
 ADD COLUMN row_count BIGINT,
 ADD CONSTRAINT geographic_imports_completion_check CHECK (
  (completed_at IS NULL AND row_count IS NULL) OR
  (completed_at IS NOT NULL AND row_count IS NOT NULL AND row_count > 0)
 );

-- Migration 038: pilot Solo participant gameplay state.
ALTER TABLE hunt_participants
  ADD COLUMN started_at TIMESTAMPTZ,
  ADD COLUMN finished_at TIMESTAMPTZ,
  ADD COLUMN last_activity_at TIMESTAMPTZ;
ALTER TABLE participant_checkpoint_access ADD COLUMN granted_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
CREATE TABLE participant_checkpoint_progress (
  hunt_id UUID NOT NULL,
  participant_id UUID NOT NULL REFERENCES hunt_participants(id) ON DELETE CASCADE,
  checkpoint_id UUID NOT NULL REFERENCES hunt_checkpoint_identities(id) ON DELETE CASCADE,
  personal_attempts INTEGER NOT NULL DEFAULT 0 CHECK (personal_attempts >= 0),
  team_attempts INTEGER NOT NULL DEFAULT 0 CHECK (team_attempts >= 0),
  personal_solved_at TIMESTAMPTZ,
  team_solved_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (participant_id, checkpoint_id),
  FOREIGN KEY (hunt_id, participant_id) REFERENCES hunt_participants(hunt_id, id) ON DELETE CASCADE
);
CREATE TABLE participant_challenge_attempts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hunt_id UUID NOT NULL REFERENCES hunts(id) ON DELETE CASCADE,
  participant_id UUID NOT NULL REFERENCES hunt_participants(id) ON DELETE CASCADE,
  checkpoint_id UUID NOT NULL REFERENCES hunt_checkpoint_identities(id) ON DELETE CASCADE,
  stage TEXT NOT NULL CHECK (stage IN ('personal', 'team')),
  correct BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX participant_challenge_attempts_participant_idx ON participant_challenge_attempts(participant_id, created_at);
CREATE TABLE participant_score_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hunt_id UUID NOT NULL REFERENCES hunts(id) ON DELETE CASCADE,
  participant_id UUID NOT NULL REFERENCES hunt_participants(id) ON DELETE CASCADE,
  checkpoint_id UUID REFERENCES hunt_checkpoint_identities(id) ON DELETE CASCADE,
  category TEXT NOT NULL CHECK (category IN ('starting_score', 'failed_attempt', 'first_attempt_bonus',
    'personal_solved', 'team_solved', 'finish_puzzle', 'mission_completion')),
  points INTEGER NOT NULL,
  event_key TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (participant_id, event_key)
);
CREATE INDEX participant_score_events_hunt_idx ON participant_score_events(hunt_id, participant_id);
CREATE TABLE hunt_help_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hunt_id UUID NOT NULL REFERENCES hunts(id) ON DELETE CASCADE,
  participant_id UUID NOT NULL REFERENCES hunt_participants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('help', 'emergency')),
  message TEXT NOT NULL DEFAULT '' CHECK (length(message) <= 500),
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  resolved_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  CHECK ((status = 'open' AND resolved_at IS NULL) OR (status = 'resolved' AND resolved_at IS NOT NULL))
);
CREATE INDEX hunt_help_requests_hunt_idx ON hunt_help_requests(hunt_id, status, created_at);

-- Migration 039: custom Hunt requests.
CREATE TABLE custom_hunt_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  submitted_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  contact_name TEXT NOT NULL CHECK (length(contact_name) BETWEEN 1 AND 120),
  contact_email TEXT NOT NULL CHECK (length(contact_email) BETWEEN 3 AND 254),
  organization_name TEXT CHECK (organization_name IS NULL OR length(organization_name) <= 160),
  city TEXT CHECK (city IS NULL OR length(city) <= 120),
  preferred_date DATE,
  participant_count INTEGER CHECK (participant_count IS NULL OR participant_count BETWEEN 1 AND 100000),
  details TEXT NOT NULL CHECK (length(details) BETWEEN 1 AND 4000),
  status TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'in_review', 'closed')),
  admin_note TEXT CHECK (admin_note IS NULL OR length(admin_note) <= 2000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX custom_hunt_requests_status_idx ON custom_hunt_requests(status, created_at DESC);

-- Migration 040: Independent Organizer workspaces and email confirmation codes.
ALTER TABLE organizations ADD COLUMN independent BOOLEAN NOT NULL DEFAULT FALSE;
CREATE TABLE email_verification_codes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('independent_organizer')),
  code_hash TEXT NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX email_verification_codes_lookup_idx ON email_verification_codes(email, purpose, created_at DESC);

-- Migration 041: Platform Settings and privileged-action Audit Log.
CREATE TABLE platform_settings (
  key TEXT PRIMARY KEY CHECK (key ~ '^[a-z][a-zA-Z]*\.[a-z][a-zA-Z]*$'),
  value JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL
);
CREATE TABLE audit_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  occurred_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_label TEXT,
  actor_roles TEXT[] NOT NULL DEFAULT '{}',
  action TEXT NOT NULL CHECK (action ~ '^[a-z_]+\.[a-z_]+$'),
  category TEXT NOT NULL CHECK (category IN ('users', 'applications', 'templates', 'hunts', 'safety', 'settings', 'requests', 'account')),
  target_type TEXT,
  target_id TEXT,
  summary TEXT NOT NULL CHECK (length(summary) BETWEEN 1 AND 500),
  details JSONB NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX audit_events_occurred_idx ON audit_events(occurred_at DESC, id DESC);
CREATE INDEX audit_events_category_idx ON audit_events(category, occurred_at DESC);
CREATE INDEX audit_events_actor_idx ON audit_events(actor_user_id, occurred_at DESC);
CREATE FUNCTION protect_audit_events() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
  -- Account deletion may only null the actor reference; history itself is immutable.
  IF TG_OP = 'UPDATE' AND ROW(NEW.id, NEW.occurred_at, NEW.actor_label, NEW.actor_roles, NEW.action, NEW.category,
    NEW.target_type, NEW.target_id, NEW.summary, NEW.details) IS NOT DISTINCT FROM ROW(OLD.id, OLD.occurred_at,
    OLD.actor_label, OLD.actor_roles, OLD.action, OLD.category, OLD.target_type, OLD.target_id, OLD.summary, OLD.details)
    AND NEW.actor_user_id IS NULL THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Audit events are append-only' USING ERRCODE = '23514';
END $$;
CREATE TRIGGER audit_events_append_only BEFORE UPDATE OR DELETE ON audit_events
  FOR EACH ROW EXECUTE FUNCTION protect_audit_events();

-- Mirror existing migration 037 before Content Library foreign keys.

CREATE TABLE geographic_regions (
 country_code TEXT NOT NULL REFERENCES countries(code),
 admin1_code TEXT NOT NULL CHECK (admin1_code ~ '^[A-Za-z0-9-]{1,40}$' AND admin1_code <> '00'),
 display_name TEXT NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 200),
 source TEXT NOT NULL DEFAULT 'geonames' CHECK (source='geonames'),
 import_id UUID NOT NULL REFERENCES geographic_imports(id),
 PRIMARY KEY(country_code,admin1_code)
);
CREATE INDEX geographic_cities_region_idx ON geographic_cities(country_code,admin1_code,geoname_id);

-- Independent reusable Content Library (migration 042).

CREATE TABLE library_content (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 owner_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 head_version INTEGER NOT NULL CHECK(head_version>=1),
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE library_content_revisions (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 content_id UUID NOT NULL REFERENCES library_content(id) ON DELETE RESTRICT,
 version INTEGER NOT NULL CHECK(version>=1),
 status TEXT NOT NULL DEFAULT 'draft' CHECK(status IN ('draft','submitted','approved','changes_requested','archived')),
 exercise JSONB NOT NULL CHECK(jsonb_typeof(exercise)='object' AND exercise->>'classification' IN ('personal','team') AND NOT exercise ? 'owner' AND NOT exercise ? 'id'),
 category TEXT CHECK(category IS NULL OR category IN ('Mathematics','History','Science','Mixed')),
 curriculum JSONB NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(curriculum)='object'),
 geographic_scope TEXT NOT NULL CHECK(geographic_scope IN ('universal','country','region','city')),
 country_code TEXT REFERENCES countries(code) ON DELETE RESTRICT,
 admin1_code TEXT,
 geographic_id BIGINT,
 created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
 UNIQUE(content_id,version),
 FOREIGN KEY(country_code,admin1_code) REFERENCES geographic_regions(country_code,admin1_code) ON DELETE RESTRICT,
 FOREIGN KEY(geographic_id,country_code) REFERENCES geographic_cities(geoname_id,country_code) ON DELETE RESTRICT,
 CHECK((geographic_scope='universal' AND country_code IS NULL AND admin1_code IS NULL AND geographic_id IS NULL)
 OR (geographic_scope='country' AND country_code IS NOT NULL AND admin1_code IS NULL AND geographic_id IS NULL)
 OR (geographic_scope='region' AND country_code IS NOT NULL AND admin1_code IS NOT NULL AND geographic_id IS NULL)
 OR (geographic_scope='city' AND country_code IS NOT NULL AND admin1_code IS NULL AND geographic_id IS NOT NULL))
);
ALTER TABLE library_content ADD FOREIGN KEY(id,head_version) REFERENCES library_content_revisions(content_id,version) DEFERRABLE INITIALLY DEFERRED;
CREATE INDEX library_content_owner_idx ON library_content(owner_id,id);
CREATE INDEX library_content_classification_idx ON library_content_revisions((exercise->>'classification'),(exercise->>'type'),category,status);
CREATE INDEX library_content_geography_idx ON library_content_revisions(country_code,admin1_code,geographic_id);
CREATE INDEX library_content_curriculum_idx ON library_content_revisions USING gin(curriculum);
CREATE FUNCTION protect_library_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Content revisions cannot be deleted' USING ERRCODE='23514'; END IF;
 IF (to_jsonb(NEW)-'status') IS DISTINCT FROM (to_jsonb(OLD)-'status') OR (OLD.status<>'draft' AND NEW.status='draft') THEN
 RAISE EXCEPTION 'Content revisions are immutable; append a revision' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER library_revision_immutable BEFORE UPDATE OR DELETE ON library_content_revisions FOR EACH ROW EXECUTE FUNCTION protect_library_revision();
CREATE FUNCTION protect_library_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.id<>OLD.id OR NEW.owner_id<>OLD.owner_id OR NEW.created_at<>OLD.created_at OR NEW.head_version<>OLD.head_version+1 THEN
 RAISE EXCEPTION 'Content ownership is immutable and heads advance one revision' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER library_identity_immutable BEFORE UPDATE ON library_content FOR EACH ROW EXECUTE FUNCTION protect_library_identity();

-- C2c Content review lifecycle

-- C2a exposes no review API. Do not invent evidence for manually promoted legacy rows.
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM library_content_revisions WHERE status<>'draft') THEN
  RAISE EXCEPTION 'Reconcile legacy non-draft Content with verified review provenance before C2c migration';
 END IF;
END $$;
ALTER TABLE library_content_revisions ADD UNIQUE(content_id,id);
CREATE TABLE library_content_review_events (
 id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
 content_id UUID NOT NULL,
 revision_id UUID NOT NULL,
 actor_user_id UUID NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
 decision TEXT NOT NULL CHECK(decision IN ('submitted','approved','changes_requested')),
 comment TEXT CHECK(comment IS NULL OR (char_length(comment) BETWEEN 3 AND 1000 AND comment=btrim(comment) AND comment ~ '[[:alnum:]]')),
 decided_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(content_id,revision_id) REFERENCES library_content_revisions(content_id,id) ON DELETE RESTRICT,
 CHECK(decision<>'changes_requested' OR comment IS NOT NULL),
 CHECK(decision<>'submitted' OR comment IS NULL)
);
CREATE UNIQUE INDEX library_content_one_submission ON library_content_review_events(revision_id) WHERE decision='submitted';
CREATE UNIQUE INDEX library_content_one_decision ON library_content_review_events(revision_id) WHERE decision IN ('approved','changes_requested');
CREATE INDEX library_content_events_history ON library_content_review_events(content_id,decided_at,id);
CREATE INDEX library_content_submitted_queue ON library_content_revisions(id) WHERE status='submitted';

CREATE OR REPLACE FUNCTION protect_library_revision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
  IF NEW.status<>'draft' THEN RAISE EXCEPTION 'New revisions must be drafts' USING ERRCODE='23514'; END IF;
  RETURN NEW;
 END IF;
 IF TG_OP='DELETE' THEN RAISE EXCEPTION 'Content revisions cannot be deleted' USING ERRCODE='23514'; END IF;
 IF (to_jsonb(NEW)-'status') IS DISTINCT FROM (to_jsonb(OLD)-'status') THEN
  RAISE EXCEPTION 'Content revisions are immutable; append a revision' USING ERRCODE='23514';
 END IF;
 IF NEW.status IS DISTINCT FROM OLD.status AND (
  pg_trigger_depth()<>2 OR NOT (
   (OLD.status='draft' AND NEW.status='submitted') OR
   (OLD.status='submitted' AND NEW.status IN ('approved','changes_requested'))
  ) OR NOT EXISTS (SELECT 1 FROM library_content_review_events e
   WHERE e.content_id=NEW.content_id AND e.revision_id=NEW.id AND e.decision=NEW.status)
 ) THEN RAISE EXCEPTION 'Content status requires a guarded review event' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER library_revision_draft_insert BEFORE INSERT ON library_content_revisions FOR EACH ROW EXECUTE FUNCTION protect_library_revision();

CREATE FUNCTION guard_library_review_event() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE c library_content%ROWTYPE; r library_content_revisions%ROWTYPE;
BEGIN
 IF TG_OP='TRUNCATE' AND NOT EXISTS(SELECT 1 FROM library_content_review_events) THEN RETURN NULL; END IF;
 IF TG_OP<>'INSERT' THEN RAISE EXCEPTION 'Content review events are append-only' USING ERRCODE='23514'; END IF;
 -- Match the application lock order: identity first, then exact revision.
 SELECT * INTO c FROM library_content WHERE id=NEW.content_id FOR UPDATE;
 SELECT * INTO r FROM library_content_revisions WHERE id=NEW.revision_id AND content_id=NEW.content_id FOR UPDATE;
 IF r.id IS NULL OR c.id IS NULL THEN RAISE EXCEPTION 'Unknown content/revision pair' USING ERRCODE='23514'; END IF;
 IF r.version<>c.head_version THEN RAISE EXCEPTION 'Obsolete content revision' USING ERRCODE='23514'; END IF;
 IF NOT EXISTS (SELECT 1 FROM users u JOIN user_roles ur ON ur.user_id=u.id
  WHERE u.id=NEW.actor_user_id AND u.account_status='active' AND NOT u.is_guest
   AND ur.role=CASE WHEN NEW.decision='submitted' THEN 'creator' ELSE 'admin' END)
 THEN RAISE EXCEPTION 'Active actor capability required' USING ERRCODE='23514'; END IF;
 IF NEW.decision='submitted' THEN
  IF r.status<>'draft' OR c.owner_id<>NEW.actor_user_id OR r.category IS NULL THEN
   RAISE EXCEPTION 'Owner can submit a classified current draft only' USING ERRCODE='23514'; END IF;
 ELSE
  IF r.status<>'submitted' OR c.owner_id=NEW.actor_user_id THEN
   RAISE EXCEPTION 'Review requires an independent Admin and exact submission' USING ERRCODE='23514'; END IF;
 END IF;
 NEW.decided_at=clock_timestamp();
 RETURN NEW;
END $$;
CREATE TRIGGER library_review_event_guard BEFORE INSERT OR UPDATE OR DELETE ON library_content_review_events FOR EACH ROW EXECUTE FUNCTION guard_library_review_event();
CREATE TRIGGER library_review_event_no_truncate BEFORE TRUNCATE ON library_content_review_events FOR EACH STATEMENT EXECUTE FUNCTION guard_library_review_event();
CREATE FUNCTION apply_library_review_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 UPDATE library_content_revisions SET status=NEW.decision WHERE id=NEW.revision_id AND content_id=NEW.content_id;
 RETURN NEW;
END $$;
CREATE TRIGGER library_review_event_apply AFTER INSERT ON library_content_review_events FOR EACH ROW EXECUTE FUNCTION apply_library_review_event();

CREATE OR REPLACE FUNCTION protect_library_identity() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.id<>OLD.id OR NEW.owner_id<>OLD.owner_id OR NEW.created_at<>OLD.created_at OR NEW.head_version<>OLD.head_version+1 THEN
  RAISE EXCEPTION 'Content ownership is immutable and heads advance one revision' USING ERRCODE='23514'; END IF;
 IF EXISTS(SELECT 1 FROM library_content_revisions WHERE content_id=OLD.id AND version=OLD.head_version AND status IN ('submitted','archived')) THEN
  RAISE EXCEPTION 'Submitted or archived heads cannot advance' USING ERRCODE='23514'; END IF;
 RETURN NEW;
END $$;

-- C2d approved discovery; keep in sync with migration 044.
CREATE INDEX library_content_approved_latest ON library_content_revisions(content_id,version DESC) WHERE status='approved';

-- C2e exact Library allocations; keep in sync with migration 045.

CREATE FUNCTION protect_template_library_allocations() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cp jsonb; a record; revision library_content_revisions%ROWTYPE; seen text[] := ARRAY[]::text[];
BEGIN
 FOR cp IN SELECT value FROM jsonb_array_elements(CASE WHEN jsonb_typeof(NEW.content->'checkpoints')='array'
   THEN NEW.content->'checkpoints' ELSE '[]'::jsonb END) LOOP
  IF NOT(cp ? 'libraryAllocations') THEN CONTINUE; END IF;
  IF TG_OP<>'INSERT' OR NEW.category IS NULL OR jsonb_typeof(cp->'libraryAllocations') IS DISTINCT FROM 'object'
    OR cp->'libraryAllocations'='{}'::jsonb THEN
   RAISE EXCEPTION 'Library allocations require a new classified immutable version' USING ERRCODE='23514'; END IF;
  FOR a IN SELECT * FROM jsonb_each(cp->'libraryAllocations') LOOP
   SELECT * INTO revision FROM library_content_revisions r
    WHERE r.id::text=a.value->>'revisionId' AND r.content_id::text=a.value->>'contentId'
      AND r.status='approved' AND EXISTS(SELECT 1 FROM library_content_review_events e
        WHERE e.content_id=r.content_id AND e.revision_id=r.id AND e.decision='approved');
   IF revision.id IS NULL OR a.key NOT IN ('personal','team') OR a.value->>'mode' NOT IN ('specific','random')
     OR a.value->>'mode' IS NULL OR a.value->'version' IS DISTINCT FROM to_jsonb(revision.version)
     OR a.value->>'classification' IS DISTINCT FROM a.key
     OR a.value->>'type' IS DISTINCT FROM revision.exercise->>'type'
     OR revision.exercise->>'classification' IS DISTINCT FROM a.key
     OR ((cp->'customExercises'->a.key) - ARRAY['id','owner']) IS DISTINCT FROM revision.exercise THEN
    RAISE EXCEPTION 'Library allocation must freeze the exact approval-backed canonical payload and identity' USING ERRCODE='23514'; END IF;
   IF a.key='personal' THEN
    IF revision.content_id::text=ANY(seen) THEN
     RAISE EXCEPTION 'Duplicate Personal Content identity across checkpoints' USING ERRCODE='23514'; END IF;
    seen:=array_append(seen,revision.content_id::text);
   END IF;
  END LOOP;
 END LOOP;
 RETURN NEW;
END $$;
CREATE TRIGGER hunt_template_versions_library_allocations BEFORE INSERT OR UPDATE ON hunt_template_versions
 FOR EACH ROW EXECUTE FUNCTION protect_template_library_allocations();

-- Region for manual Localities and proposals (migration 046). Linked Localities derive it from the catalog.
ALTER TABLE localities ADD COLUMN admin1_code TEXT
  CHECK (admin1_code ~ '^[A-Za-z0-9-]{1,40}$' AND admin1_code NOT IN ('00','unspecified'));
CREATE INDEX localities_region_idx ON localities (country_code, admin1_code);
ALTER TABLE locality_proposals ADD COLUMN admin1_code TEXT
  CHECK (admin1_code ~ '^[A-Za-z0-9-]{1,40}$' AND admin1_code NOT IN ('00','unspecified'));

-- Custom Hunt workflow and email outbox; keep in sync with migration 046.
ALTER TABLE custom_hunt_requests
  ADD COLUMN organization_id UUID REFERENCES organizations(id) ON DELETE SET NULL,
  ADD COLUMN assigned_creator_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN assigned_at TIMESTAMPTZ,
  ADD COLUMN organizer_note TEXT CHECK (organizer_note IS NULL OR length(organizer_note) <= 2000),
  ADD COLUMN completed_at TIMESTAMPTZ;
ALTER TABLE custom_hunt_requests DROP CONSTRAINT custom_hunt_requests_status_check;
ALTER TABLE custom_hunt_requests ADD CONSTRAINT custom_hunt_requests_status_check
  CHECK (status IN ('new', 'in_review', 'assigned', 'in_progress', 'completed', 'rejected', 'closed'));
CREATE INDEX custom_hunt_requests_creator_idx ON custom_hunt_requests(assigned_creator_user_id) WHERE assigned_creator_user_id IS NOT NULL;
CREATE INDEX custom_hunt_requests_organization_idx ON custom_hunt_requests(organization_id) WHERE organization_id IS NOT NULL;
CREATE INDEX custom_hunt_requests_submitter_idx ON custom_hunt_requests(submitted_by_user_id) WHERE submitted_by_user_id IS NOT NULL;

ALTER TABLE hunt_templates
  ADD COLUMN custom_request_id UUID UNIQUE REFERENCES custom_hunt_requests(id) ON DELETE RESTRICT;

-- Transactional outbox: rows are written with the business change and delivered after commit.
CREATE TABLE email_outbox (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind TEXT NOT NULL CHECK (length(kind) BETWEEN 1 AND 80),
  to_address TEXT NOT NULL CHECK (length(to_address) BETWEEN 3 AND 254),
  subject TEXT NOT NULL CHECK (length(subject) BETWEEN 1 AND 300),
  body TEXT NOT NULL CHECK (length(body) BETWEEN 1 AND 20000),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'logged', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  sent_at TIMESTAMPTZ
);
CREATE INDEX email_outbox_pending_idx ON email_outbox(created_at) WHERE status = 'pending';

-- GeoNames admin2 subdivisions under an admin1 region (migration 047). Written only by the importer.
CREATE TABLE geographic_subregions (
 country_code TEXT NOT NULL REFERENCES countries(code),
 admin1_code TEXT NOT NULL CHECK (admin1_code ~ '^[A-Za-z0-9-]{1,40}$' AND admin1_code <> '00'),
 admin2_code TEXT NOT NULL CHECK (admin2_code ~ '^[A-Za-z0-9-]{1,40}$' AND admin2_code <> '00'),
 display_name TEXT NOT NULL CHECK (length(btrim(display_name)) BETWEEN 1 AND 200),
 source TEXT NOT NULL DEFAULT 'geonames' CHECK (source='geonames'),
 import_id UUID NOT NULL REFERENCES geographic_imports(id),
 PRIMARY KEY(country_code,admin1_code,admin2_code)
);
CREATE INDEX geographic_cities_subregion_idx ON geographic_cities(country_code,admin1_code,admin2_code,geoname_id);

-- Shared Team Challenge results; keep in sync with migration 048.
CREATE TABLE team_checkpoint_progress (
  hunt_id UUID NOT NULL,
  team_id UUID NOT NULL,
  checkpoint_id UUID NOT NULL REFERENCES hunt_checkpoint_identities(id) ON DELETE CASCADE,
  attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  solved_at TIMESTAMPTZ,
  solved_by_participant_id UUID REFERENCES hunt_participants(id) ON DELETE SET NULL,
  submitted_answer TEXT,
  PRIMARY KEY (team_id, checkpoint_id),
  FOREIGN KEY (hunt_id, team_id) REFERENCES teams(hunt_id, id) ON DELETE CASCADE,
  CHECK ((solved_at IS NULL) = (submitted_answer IS NULL))
);

-- Team contributor key slots; keep in sync with migration 049.
ALTER TABLE teams ADD COLUMN formed_at TIMESTAMPTZ;
ALTER TABLE team_members ADD COLUMN slot INTEGER CHECK (slot >= 1), ADD CONSTRAINT team_members_slot_key UNIQUE (team_id, slot);
UPDATE team_members m SET slot = s.slot FROM (SELECT hunt_participant_id,
  row_number() OVER (PARTITION BY team_id ORDER BY joined_at, hunt_participant_id) AS slot FROM team_members) s
  WHERE s.hunt_participant_id = m.hunt_participant_id;
UPDATE teams SET formed_at = now();

-- Prize inventory, Special Award types, Hunt prize configuration and locked results; keep in sync with migration 050.
CREATE TABLE prizes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  pool TEXT NOT NULL CHECK (pool IN ('general', 'dedicated')),
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 120),
  description TEXT CHECK (description IS NULL OR length(description) <= 500),
  kind TEXT NOT NULL CHECK (kind IN ('physical', 'virtual')),
  quantity_total INTEGER NOT NULL CHECK (quantity_total BETWEEN 1 AND 100000),
  scope_country TEXT,
  scope_region TEXT,
  scope_city TEXT,
  scope_organization_id UUID REFERENCES organizations(id) ON DELETE RESTRICT,
  scope_hunt_id UUID REFERENCES hunts(id) ON DELETE RESTRICT,
  owner_organization_id UUID REFERENCES organizations(id) ON DELETE RESTRICT,
  created_by_user_id UUID NOT NULL REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'locked', 'blocked')),
  status_reason TEXT CHECK (status_reason IS NULL OR length(status_reason) <= 500),
  status_changed_by_user_id UUID REFERENCES users(id),
  status_changed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- General prizes are platform-wide; a Dedicated prize names at least one scope.
  CHECK (pool <> 'general' OR (scope_country IS NULL AND scope_region IS NULL AND scope_city IS NULL
    AND scope_organization_id IS NULL AND scope_hunt_id IS NULL AND owner_organization_id IS NULL)),
  CHECK (pool <> 'dedicated' OR num_nonnulls(scope_country, scope_region, scope_city, scope_organization_id, scope_hunt_id) > 0)
);
CREATE INDEX prizes_pool_status_idx ON prizes(pool, status);
CREATE INDEX prizes_owner_idx ON prizes(owner_organization_id);

CREATE TABLE special_award_types (
  key TEXT PRIMARY KEY CHECK (key ~ '^[a-z0-9][a-z0-9-]{1,59}$'),
  name TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
  description TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL CHECK (scope IN ('team', 'personal')),
  metric TEXT CHECK (metric IS NULL OR metric IN ('team_accuracy', 'personal_accuracy')),
  rule TEXT NOT NULL DEFAULT '',
  eligibility TEXT NOT NULL DEFAULT '',
  min_attempts INTEGER NOT NULL DEFAULT 1 CHECK (min_attempts BETWEEN 1 AND 100),
  active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Only a type with a computable metric can be offered and allocated.
  CHECK (NOT active OR metric IS NOT NULL)
);
INSERT INTO special_award_types (key, name, description, scope, metric, rule, eligibility, active) VALUES
  ('team-precision', 'Team Challenge Accuracy', 'Recognizes accurate collective decisions across the Hunt.', 'team', 'team_accuracy',
   'Highest correct Team Challenge answers ÷ submitted Team Challenge answers.', 'At least one submitted Team Challenge answer.', true),
  ('personal-precision', 'Personal Challenge Accuracy', 'Recognizes careful and accurate individual problem solving.', 'personal', 'personal_accuracy',
   'Highest correct Personal Challenge answers ÷ submitted Personal Challenge answers.', 'At least one submitted Personal Challenge answer.', true),
  ('everyone-contributed', 'Everyone Contributed', 'Recognizes balanced participation, not one dominant player.', 'team', NULL,
   'Highest percentage of team stages where every active member contributed.', 'At least three completed team stages.', false),
  ('strong-comeback', 'Strong Comeback', 'Recognizes constructive recovery when the first approach fails.', 'team', NULL,
   'Most challenges solved after an incorrect attempt without revealing the solution.', 'Complete the Hunt without abandoning a team stage.', false),
  ('consistent-team', 'Consistent Team', 'Recognizes reliable participation throughout the whole Hunt.', 'team', NULL,
   'Highest percentage of checkpoints with no skipped personal or team contribution.', 'Complete at least 70% of checkpoints.', false),
  ('persistent-solver', 'Persistent Solver', 'Recognizes persistence and learning from an unsuccessful attempt.', 'personal', NULL,
   'Most personal challenges solved after a wrong attempt without revealing the solution.', 'Complete at least three personal challenges.', false),
  ('smart-help', 'Smart Help Use', 'Recognizes effective use of help while preserving ownership of the answer.', 'personal', NULL,
   'Most challenges solved after a hint without revealing the solution.', 'At least one hint-assisted correct solution.', false),
  ('reliable-contributor', 'Reliable Contributor', 'Recognizes dependable participation at every team stage.', 'personal', NULL,
   'Highest percentage of assigned challenges completed and contributions submitted.', 'Complete at least 70% of assigned personal challenges.', false);

-- Hunt prize configuration extends the existing reward rows: an inventory prize, its distribution and logistics.
ALTER TABLE hunt_leaderboard_rewards DROP CONSTRAINT hunt_leaderboard_rewards_provider_check,
  ADD CONSTRAINT hunt_leaderboard_rewards_provider_check CHECK (provider IN ('organizer', 'tedix_inventory', 'inventory')),
  ADD COLUMN prize_id UUID REFERENCES prizes(id) ON DELETE RESTRICT,
  ADD COLUMN distribution TEXT NOT NULL DEFAULT 'shared' CHECK (distribution IN ('shared', 'per_member')),
  ADD COLUMN logistics_method TEXT CHECK (logistics_method IS NULL OR logistics_method IN ('pickup', 'organization_pickup', 'delivery', 'digital', 'custom')),
  ADD COLUMN logistics_instructions TEXT CHECK (logistics_instructions IS NULL OR length(logistics_instructions) <= 1000),
  ADD CONSTRAINT hunt_leaderboard_rewards_inventory_check CHECK ((provider = 'inventory') = (prize_id IS NOT NULL)),
  ADD CONSTRAINT hunt_leaderboard_rewards_inventory_name_check CHECK (provider <> 'inventory' OR name IS NOT NULL);
ALTER TABLE hunt_special_awards DROP CONSTRAINT hunt_special_awards_provider_check,
  ADD CONSTRAINT hunt_special_awards_provider_check CHECK (provider IN ('organizer', 'tedix_inventory', 'inventory')),
  ADD COLUMN prize_id UUID REFERENCES prizes(id) ON DELETE RESTRICT,
  ADD COLUMN distribution TEXT NOT NULL DEFAULT 'shared' CHECK (distribution IN ('shared', 'per_member')),
  ADD COLUMN logistics_method TEXT CHECK (logistics_method IS NULL OR logistics_method IN ('pickup', 'organization_pickup', 'delivery', 'digital', 'custom')),
  ADD COLUMN logistics_instructions TEXT CHECK (logistics_instructions IS NULL OR length(logistics_instructions) <= 1000),
  ADD COLUMN winners INTEGER NOT NULL DEFAULT 1 CHECK (winners BETWEEN 1 AND 10),
  ADD COLUMN eligible_top_percent INTEGER CHECK (eligible_top_percent IS NULL OR eligible_top_percent BETWEEN 1 AND 100),
  ADD CONSTRAINT hunt_special_awards_inventory_check CHECK ((provider = 'inventory') = (prize_id IS NOT NULL)),
  ADD CONSTRAINT hunt_special_awards_inventory_name_check CHECK (provider <> 'inventory' OR name IS NOT NULL);
CREATE INDEX hunt_leaderboard_rewards_prize_idx ON hunt_leaderboard_rewards(prize_id) WHERE prize_id IS NOT NULL;
CREATE INDEX hunt_special_awards_prize_idx ON hunt_special_awards(prize_id) WHERE prize_id IS NOT NULL;

-- Actual start, so the close countdown runs from when the Organizer started the Hunt. Hunts already running get a
-- full duration from this upgrade rather than being closed at once by a scheduled start in the past.
ALTER TABLE hunts ADD COLUMN started_at TIMESTAMPTZ;
UPDATE hunts SET started_at = now() WHERE status IN ('active', 'paused');

CREATE TABLE hunt_results (
  hunt_id UUID PRIMARY KEY REFERENCES hunts(id) ON DELETE CASCADE,
  competitor_kind TEXT NOT NULL CHECK (competitor_kind IN ('team', 'participant')),
  closed_reason TEXT NOT NULL CHECK (closed_reason IN ('organizer', 'admin', 'schedule', 'all_finished')),
  locked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ceremony_starts_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  policy JSONB NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE hunt_result_entries (
  hunt_id UUID NOT NULL REFERENCES hunt_results(hunt_id) ON DELETE CASCADE,
  rank INTEGER NOT NULL CHECK (rank >= 1),
  competitor_id UUID NOT NULL,
  display_name TEXT NOT NULL,
  score INTEGER NOT NULL,
  finished_at TIMESTAMPTZ,
  team_correct INTEGER NOT NULL DEFAULT 0,
  team_attempts INTEGER NOT NULL DEFAULT 0,
  personal_correct INTEGER NOT NULL DEFAULT 0,
  personal_attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hunt_id, rank),
  UNIQUE (hunt_id, competitor_id)
);

-- Who a result entry stands for: the participant itself, or each real member of a Team.
CREATE TABLE hunt_result_members (
  hunt_id UUID NOT NULL,
  competitor_id UUID NOT NULL,
  participant_id UUID NOT NULL REFERENCES hunt_participants(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  PRIMARY KEY (hunt_id, participant_id),
  FOREIGN KEY (hunt_id, competitor_id) REFERENCES hunt_result_entries(hunt_id, competitor_id) ON DELETE CASCADE
);

CREATE TABLE hunt_prize_awards (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hunt_id UUID NOT NULL REFERENCES hunt_results(hunt_id) ON DELETE CASCADE,
  award_type TEXT NOT NULL CHECK (award_type IN ('place', 'special')),
  source_reward_id UUID NOT NULL,
  slot INTEGER NOT NULL DEFAULT 1 CHECK (slot >= 1),
  place INTEGER,
  special_type_key TEXT REFERENCES special_award_types(key),
  award_name TEXT NOT NULL,
  prize_id UUID REFERENCES prizes(id) ON DELETE RESTRICT,
  prize_name TEXT,
  prize_description TEXT,
  prize_kind TEXT CHECK (prize_kind IS NULL OR prize_kind IN ('physical', 'virtual')),
  distribution TEXT NOT NULL CHECK (distribution IN ('shared', 'per_member')),
  units_per_recipient INTEGER NOT NULL CHECK (units_per_recipient >= 1),
  units_total INTEGER NOT NULL CHECK (units_total >= 0),
  status TEXT NOT NULL CHECK (status IN ('awarded', 'unfilled', 'withheld')),
  status_reason TEXT,
  competitor_id UUID,
  winner_name TEXT,
  winner_rank INTEGER,
  winner_score INTEGER,
  accuracy NUMERIC(5,4),
  logistics_method TEXT,
  logistics_instructions TEXT,
  reveal_order INTEGER NOT NULL,
  claim_status TEXT NOT NULL DEFAULT 'pending' CHECK (claim_status IN ('pending', 'ready', 'handed_over', 'delivered', 'cancelled')),
  claim_updated_at TIMESTAMPTZ,
  claim_updated_by_user_id UUID REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (hunt_id, award_type, source_reward_id, slot),
  CHECK ((status = 'awarded') = (competitor_id IS NOT NULL)),
  CHECK (status = 'awarded' OR units_total = 0)
);
CREATE INDEX hunt_prize_awards_prize_idx ON hunt_prize_awards(prize_id) WHERE prize_id IS NOT NULL;
CREATE INDEX hunt_prize_awards_competitor_idx ON hunt_prize_awards(hunt_id, competitor_id);

-- 051_template_images: Creator-uploaded reference images (landmark recognition), referenced by checkpoint landmarkImageId.
CREATE TABLE template_images (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by_user_id UUID NOT NULL REFERENCES users(id),
  content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  byte_size INTEGER NOT NULL CHECK (byte_size BETWEEN 1 AND 2097152),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  data BYTEA NOT NULL CHECK (octet_length(data) = byte_size),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX template_images_creator_idx ON template_images(created_by_user_id);
