import type { PoolClient } from 'pg';
import { pool } from '../lib/postgres.js';
import type { RewardKind, RewardProvider, VirtualRewardCategory } from '../domain/rewards.js';
import type { LogisticsMethod, PrizeDistribution } from '../domain/prizes.js';
import type { HuntReadinessIssue } from '../domain/huntReadiness.js';

export interface RewardDetails {
  provider: RewardProvider;
  kind: RewardKind;
  category: VirtualRewardCategory | null;
  name: string | null;
  description: string | null;
  quantity: number;
  /** Inventory prize (provider 'inventory'); its name, description and kind are copied onto the row when saved. */
  prizeId: string | null;
  distribution: PrizeDistribution;
  logisticsMethod: LogisticsMethod | null;
  logisticsInstructions: string | null;
}

export interface LeaderboardReward extends RewardDetails {
  id: string;
  huntId: string;
  place: number;
}

export interface SpecialAward extends RewardDetails {
  id: string;
  huntId: string;
  definitionKey: string;
  /** How many competitors receive this award (each one is a separate winner). */
  winners: number;
  /** Only competitors ranked within this top percentage are eligible; null for everyone. */
  eligibleTopPercent: number | null;
}

const mapCommon = (row: any): RewardDetails => ({
  provider: row.provider, kind: row.kind, category: row.category ?? null,
  name: row.name ?? null, description: row.description ?? null, quantity: row.quantity,
  prizeId: row.prize_id ?? null, distribution: row.distribution ?? 'shared',
  logisticsMethod: row.logistics_method ?? null, logisticsInstructions: row.logistics_instructions ?? null,
});
const mapLeaderboard = (row: any): LeaderboardReward => ({
  id: row.id, huntId: row.hunt_id, place: row.place, ...mapCommon(row),
});
const mapSpecial = (row: any): SpecialAward => ({
  id: row.id, huntId: row.hunt_id, definitionKey: row.definition_key, winners: row.winners ?? 1,
  eligibleTopPercent: row.eligible_top_percent ?? null, ...mapCommon(row),
});

const detailsValues = (details: RewardDetails) => [
  details.provider, details.kind, details.category, details.name, details.description, details.quantity,
  details.prizeId, details.distribution, details.logisticsMethod, details.logisticsInstructions,
];
type Db = Pick<PoolClient, 'query'>;

export const HuntReward = {
  async list(huntId: string): Promise<{ leaderboard: LeaderboardReward[]; specialAwards: SpecialAward[] }> {
    const [leaderboard, special] = await Promise.all([
      pool.query('SELECT * FROM hunt_leaderboard_rewards WHERE hunt_id = $1 ORDER BY place', [huntId]),
      pool.query('SELECT * FROM hunt_special_awards WHERE hunt_id = $1 ORDER BY created_at, id', [huntId]),
    ]);
    return { leaderboard: leaderboard.rows.map(mapLeaderboard), specialAwards: special.rows.map(mapSpecial) };
  },

  async findLeaderboard(huntId: string, id: string): Promise<LeaderboardReward | null> {
    const { rows } = await pool.query(
      'SELECT * FROM hunt_leaderboard_rewards WHERE hunt_id = $1 AND id = $2 LIMIT 1', [huntId, id],
    );
    return rows[0] ? mapLeaderboard(rows[0]) : null;
  },

  async findSpecial(huntId: string, id: string): Promise<SpecialAward | null> {
    const { rows } = await pool.query(
      'SELECT * FROM hunt_special_awards WHERE hunt_id = $1 AND id = $2 LIMIT 1', [huntId, id],
    );
    return rows[0] ? mapSpecial(rows[0]) : null;
  },

  async createLeaderboard(huntId: string, place: number, details: RewardDetails, db: Db = pool): Promise<LeaderboardReward | null> {
    const { rows } = await db.query(
      `INSERT INTO hunt_leaderboard_rewards
         (hunt_id, place, provider, kind, category, name, description, quantity, prize_id, distribution, logistics_method, logistics_instructions)
       SELECT id, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12 FROM hunts WHERE id = $1 AND status = 'draft'
       RETURNING *`, [huntId, place, ...detailsValues(details)],
    );
    return rows[0] ? mapLeaderboard(rows[0]) : null;
  },

  async updateLeaderboard(huntId: string, id: string, place: number, details: RewardDetails, db: Db = pool): Promise<LeaderboardReward | null> {
    const { rows } = await db.query(
      `UPDATE hunt_leaderboard_rewards r SET
         place = $3, provider = $4, kind = $5, category = $6, name = $7,
         description = $8, quantity = $9, prize_id = $10, distribution = $11, logistics_method = $12,
         logistics_instructions = $13, updated_at = now()
       FROM hunts h WHERE r.id = $2 AND r.hunt_id = $1 AND h.id = r.hunt_id AND h.status = 'draft'
       RETURNING r.*`, [huntId, id, place, ...detailsValues(details)],
    );
    return rows[0] ? mapLeaderboard(rows[0]) : null;
  },

  async deleteLeaderboard(huntId: string, id: string): Promise<boolean> {
    const result = await pool.query(
      `DELETE FROM hunt_leaderboard_rewards r USING hunts h
       WHERE r.id = $2 AND r.hunt_id = $1 AND h.id = r.hunt_id AND h.status = 'draft'`, [huntId, id],
    );
    return (result.rowCount ?? 0) > 0;
  },

  async createSpecial(huntId: string, definitionKey: string, winners: number, eligibleTopPercent: number | null,
    details: RewardDetails, db: Db = pool): Promise<SpecialAward | null> {
    const { rows } = await db.query(
      `INSERT INTO hunt_special_awards
         (hunt_id, definition_key, provider, kind, category, name, description, quantity, prize_id, distribution, logistics_method,
          logistics_instructions, winners, eligible_top_percent)
       SELECT id, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14 FROM hunts WHERE id = $1 AND status = 'draft'
       RETURNING *`, [huntId, definitionKey, ...detailsValues(details), winners, eligibleTopPercent],
    );
    return rows[0] ? mapSpecial(rows[0]) : null;
  },

  async updateSpecial(huntId: string, id: string, definitionKey: string, winners: number, eligibleTopPercent: number | null,
    details: RewardDetails, db: Db = pool): Promise<SpecialAward | null> {
    const { rows } = await db.query(
      `UPDATE hunt_special_awards r SET
         definition_key = $3, provider = $4, kind = $5, category = $6, name = $7,
         description = $8, quantity = $9, prize_id = $10, distribution = $11, logistics_method = $12,
         logistics_instructions = $13, winners = $14, eligible_top_percent = $15, updated_at = now()
       FROM hunts h WHERE r.id = $2 AND r.hunt_id = $1 AND h.id = r.hunt_id AND h.status = 'draft'
       RETURNING r.*`, [huntId, id, definitionKey, ...detailsValues(details), winners, eligibleTopPercent],
    );
    return rows[0] ? mapSpecial(rows[0]) : null;
  },

  async deleteSpecial(huntId: string, id: string): Promise<boolean> {
    const result = await pool.query(
      `DELETE FROM hunt_special_awards r USING hunts h
       WHERE r.id = $2 AND r.hunt_id = $1 AND h.id = r.hunt_id AND h.status = 'draft'`, [huntId, id],
    );
    return (result.rowCount ?? 0) > 0;
  },

  /** Publishing is refused while a configured inventory prize is blocked or a Special Award type was retired. */
  async publishIssues(db: Db, huntId: string): Promise<HuntReadinessIssue[]> {
    const { rows } = await db.query(`SELECT p.name FROM prizes p WHERE p.status='blocked' AND p.id IN (
        SELECT prize_id FROM hunt_leaderboard_rewards WHERE hunt_id=$1 UNION SELECT prize_id FROM hunt_special_awards WHERE hunt_id=$1)
      ORDER BY p.name`, [huntId]);
    const { rows: retired } = await db.query(`SELECT s.definition_key FROM hunt_special_awards s
      LEFT JOIN special_award_types t ON t.key=s.definition_key WHERE s.hunt_id=$1 AND t.active IS NOT TRUE`, [huntId]);
    return [
      ...rows.map(r => ({ section: 'options' as const, field: 'rewards', message: `Replace the blocked prize "${r.name}" in Rewards` })),
      ...retired.length ? [{ section: 'options' as const, field: 'rewards', message: 'Remove Special Awards that are no longer offered' }] : [],
    ];
  },
};
