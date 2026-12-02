import type { PoolClient } from 'pg';
import { pool } from '../lib/postgres.js';

export interface ITeam {
  id: string;
  huntId: string;
  name: string;
  createdAt: Date;
}

export interface ITeamMember {
  huntId: string;
  teamId: string;
  huntParticipantId: string;
  joinedAt: Date;
}

const mapTeam = (row: any): ITeam => ({
  id: row.id,
  huntId: row.hunt_id,
  name: row.name,
  createdAt: row.created_at,
});

const mapMember = (row: any): ITeamMember => ({
  huntId: row.hunt_id,
  teamId: row.team_id,
  huntParticipantId: row.hunt_participant_id,
  joinedAt: row.joined_at,
});

export const Team = {
  /**
   * Places a Team Hunters participant who finished their Personal challenge in the first Team with a free slot, or a
   * new one. The caller holds the Hunt row lock, so concurrent completions cannot overfill a Team or share a slot.
   */
  async ensureMembership(client: PoolClient, hunt: { id: string; team_size: number | null }, participantId: string): Promise<void> {
    if ((await client.query('SELECT 1 FROM team_members WHERE hunt_id=$1 AND hunt_participant_id=$2', [hunt.id, participantId])).rowCount) return;
    const size = hunt.team_size ?? 4;
    const { rows: open } = await client.query(`SELECT t.id FROM teams t WHERE t.hunt_id=$1 AND t.formed_at IS NULL
      AND (SELECT count(*) FROM team_members m WHERE m.team_id=t.id) < $2 ORDER BY t.created_at, t.id LIMIT 1`, [hunt.id, size]);
    const teamId = open[0]?.id ?? (await client.query(`INSERT INTO teams(hunt_id,name)
      SELECT $1, 'Team ' || (count(*)+1) FROM teams WHERE hunt_id=$1 RETURNING id`, [hunt.id])).rows[0].id;
    const { rows } = await client.query(`INSERT INTO team_members(hunt_id,team_id,hunt_participant_id,slot)
      SELECT $1,$2,$3,COALESCE(max(slot),0)+1 FROM team_members WHERE team_id=$2 RETURNING slot`, [hunt.id, teamId, participantId]);
    if (rows[0].slot >= size) await client.query('UPDATE teams SET formed_at=now() WHERE id=$1', [teamId]);
  },

  /**
   * Slots of an unformed Team that joined participants can still fill. With nobody left to fill them the line-up is
   * frozen and Virtual Tedix takes the rest, so later joins never change whose key is whose or hide a revealed key.
   */
  async openSlots(client: PoolClient, hunt: { id: string; team_size: number | null }, teamId: string): Promise<number> {
    const { rows } = await client.query(`SELECT t.formed_at,
        (SELECT count(*)::int FROM team_members m WHERE m.team_id=t.id) AS members,
        (SELECT count(*)::int FROM hunt_participants hp JOIN users u ON u.id=hp.user_id AND u.account_status='active'
          WHERE hp.hunt_id=t.hunt_id AND hp.finished_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM team_members m WHERE m.hunt_participant_id=hp.id)) AS unplaced
      FROM teams t WHERE t.id=$1`, [teamId]);
    const { formed_at: formed, members, unplaced } = rows[0];
    if (formed) return 0;
    const open = Math.min((hunt.team_size ?? 4) - members, unplaced);
    if (open <= 0) await client.query('UPDATE teams SET formed_at=now() WHERE id=$1', [teamId]);
    return Math.max(open, 0);
  },

  async create(huntId: string, name: string): Promise<ITeam> {
    const { rows } = await pool.query(
      'INSERT INTO teams (hunt_id, name) VALUES ($1, $2) RETURNING *',
      [huntId, name],
    );
    return mapTeam(rows[0]);
  },

  async findById(id: string): Promise<ITeam | null> {
    const { rows } = await pool.query('SELECT * FROM teams WHERE id = $1 LIMIT 1', [id]);
    return rows[0] ? mapTeam(rows[0]) : null;
  },

  async addParticipant(teamId: string, huntParticipantId: string): Promise<ITeamMember | null> {
    const { rows } = await pool.query(
      `INSERT INTO team_members (hunt_id, team_id, hunt_participant_id)
       SELECT t.hunt_id, t.id, hp.id
         FROM teams t
         JOIN hunt_participants hp ON hp.hunt_id = t.hunt_id
        WHERE t.id = $1 AND hp.id = $2
       ON CONFLICT DO NOTHING
       RETURNING *`,
      [teamId, huntParticipantId],
    );
    return rows[0] ? mapMember(rows[0]) : null;
  },
};
