import type { Migration } from './types.js';

/**
 * A member's slot is their contributor key for the whole Hunt. formed_at freezes the line-up: slots still empty then
 * belong to Virtual Tedix, which is never an account or a participant row.
 */
export const teamKeySlotsSql = `
ALTER TABLE teams ADD COLUMN formed_at TIMESTAMPTZ;
ALTER TABLE team_members ADD COLUMN slot INTEGER CHECK (slot >= 1), ADD CONSTRAINT team_members_slot_key UNIQUE (team_id, slot);
UPDATE team_members m SET slot = s.slot FROM (SELECT hunt_participant_id,
  row_number() OVER (PARTITION BY team_id ORDER BY joined_at, hunt_participant_id) AS slot FROM team_members) s
  WHERE s.hunt_participant_id = m.hunt_participant_id;
UPDATE teams SET formed_at = now();
`;

const migration: Migration = {
  id: '049_team_key_slots',
  async up(client) { await client.query(teamKeySlotsSql); },
};
export default migration;
