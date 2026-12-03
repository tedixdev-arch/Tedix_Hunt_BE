import type { Migration } from './types.js';

/**
 * Prize inventory (General and Dedicated pools), Admin-defined Special Award types, Hunt prize configuration on the
 * existing reward rows, and the locked results a closed Hunt is ranked and awarded from. Result tables are written
 * once per Hunt (idempotent close) and never updated by gameplay; only an award's claim status changes afterwards.
 */
export const prizeAllocationSql = `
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
`;

const migration: Migration = {
  id: '050_prize_allocation',
  async up(client) { await client.query(prizeAllocationSql); },
};
export default migration;
