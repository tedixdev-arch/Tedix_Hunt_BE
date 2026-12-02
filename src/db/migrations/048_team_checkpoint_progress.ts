import type { Migration } from './types.js';

/** One shared Team Challenge result per Team and checkpoint. The primary key makes a second result impossible. */
export const teamCheckpointProgressSql = `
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
`;

const migration: Migration = {
  id: '048_team_checkpoint_progress',
  async up(client) { await client.query(teamCheckpointProgressSql); },
};
export default migration;
