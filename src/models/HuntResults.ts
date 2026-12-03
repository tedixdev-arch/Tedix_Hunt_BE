import type { PoolClient } from 'pg';
import { pool } from '../lib/postgres.js';
import { fail } from '../domain/participantAccess.js';
import {
  ALLOCATION_POLICY, allocatePrizes, ceremonySchedule, rankCompetitors,
  type Competitor, type PlaceConfig, type PrizeSource, type SpecialConfig,
} from '../domain/prizeAllocation.js';
import { closesAtSql, isClaimStatus } from '../domain/prizes.js';
import { virtualRewardCategories } from '../domain/rewards.js';
import { leaderboardRows } from './Gameplay.js';
import { Audit } from './Audit.js';
import { inTransaction } from './Prize.js';
import type { IUser } from './User.js';

export type CloseReason = 'organizer' | 'admin' | 'schedule' | 'all_finished';
type Actor = Pick<IUser, 'id' | 'email' | 'name' | 'roles' | 'isGuest'>;

/** Prize shown for a configured reward row; legacy Organizer and Tedix rewards keep their existing presentation. */
function prizeSource(row: any): PrizeSource {
  const legacyName = row.provider === 'organizer' ? row.name
    : row.kind === 'physical' ? 'Tedix Mystery Physical Reward'
      : virtualRewardCategories.find(c => c.key === row.category)?.label ?? 'Tedix virtual reward';
  return {
    prizeId: row.prize_id ?? null,
    prizeName: row.provider === 'inventory' ? row.prize_name ?? row.name : legacyName,
    prizeDescription: row.provider === 'inventory' ? row.prize_description ?? row.description : row.description ?? null,
    prizeKind: row.provider === 'inventory' ? row.prize_kind ?? row.kind : row.kind,
    // Admin blocked an inappropriate prize: it is withheld even though it was configured before the block.
    prizeUnavailable: row.provider === 'inventory' && row.prize_status === 'blocked',
    distribution: row.distribution ?? 'shared', quantity: row.quantity,
    logisticsMethod: row.logistics_method ?? null, logisticsInstructions: row.logistics_instructions ?? null,
  };
}

async function competitorsOf(client: PoolClient, hunt: { id: string; hunt_format: string | null }) {
  const board = await leaderboardRows(client, hunt.id);
  const { rows: stats } = await client.query(`SELECT participant_id,
      count(*) FILTER (WHERE stage='team')::int AS team_attempts, count(*) FILTER (WHERE stage='team' AND correct)::int AS team_correct,
      count(*) FILTER (WHERE stage='personal')::int AS personal_attempts, count(*) FILTER (WHERE stage='personal' AND correct)::int AS personal_correct
    FROM participant_challenge_attempts WHERE hunt_id=$1 GROUP BY participant_id`, [hunt.id]);
  const statBy = new Map(stats.map(s => [s.participant_id, s]));
  const sum = (ids: string[], key: string) => ids.reduce((total, id) => total + (statBy.get(id)?.[key] ?? 0), 0);
  const accuracy = (ids: string[]) => ({ teamCorrect: sum(ids, 'team_correct'), teamAttempts: sum(ids, 'team_attempts'),
    personalCorrect: sum(ids, 'personal_correct'), personalAttempts: sum(ids, 'personal_attempts') });
  const names = new Map<string, string>(board.map(row => [row.id, row.displayName]));

  if (hunt.hunt_format !== 'team') {
    const competitors: Competitor[] = board.map(row => ({ competitorId: row.id, displayName: row.displayName, score: row.score,
      finishedAt: row.finished_at ?? null, order: new Date(row.joined_at).getTime(), memberIds: [row.id], ...accuracy([row.id]) }));
    return { kind: 'participant' as const, competitors, names };
  }
  // Team Hunters compete as Teams. Participants never placed in a Team (no Personal challenge finished) do not rank.
  const { rows: teams } = await client.query(`SELECT t.id, t.name, t.created_at, array_agg(m.hunt_participant_id ORDER BY m.slot) AS members
    FROM teams t JOIN team_members m ON m.team_id=t.id WHERE t.hunt_id=$1 GROUP BY t.id ORDER BY t.created_at, t.id`, [hunt.id]);
  const byId = new Map(board.map(row => [row.id, row]));
  const competitors: Competitor[] = teams.map(team => {
    const members = (team.members as string[]).filter(id => byId.has(id));
    const rows = members.map(id => byId.get(id)!);
    const finished = rows.length > 0 && rows.every(r => r.finished_at);
    return { competitorId: team.id, displayName: team.name, memberIds: members,
      score: rows.length ? Math.round(rows.reduce((t, r) => t + r.score, 0) / rows.length) : 0,
      finishedAt: finished ? new Date(Math.max(...rows.map(r => new Date(r.finished_at).getTime()))) : null,
      order: new Date(team.created_at).getTime(), ...accuracy(members) };
  });
  return { kind: 'team' as const, competitors, names };
}

/**
 * Locks scores, ranks and allocates prizes for a Hunt the caller has already set to finished while holding its row
 * lock. Idempotent: a Hunt is ranked once, and later calls leave the saved results untouched.
 */
async function finalize(client: PoolClient, huntId: string, reason: CloseReason): Promise<boolean> {
  if ((await client.query('SELECT 1 FROM hunt_results WHERE hunt_id=$1', [huntId])).rowCount) return false;
  const hunt = (await client.query('SELECT id, hunt_format FROM hunts WHERE id=$1', [huntId])).rows[0];
  const { kind, competitors, names } = await competitorsOf(client, hunt);
  const ranked = rankCompetitors(competitors);
  const { rows: placeRows } = await client.query(`SELECT r.*, p.status AS prize_status, p.name AS prize_name, p.description AS prize_description,
      p.kind AS prize_kind FROM hunt_leaderboard_rewards r LEFT JOIN prizes p ON p.id=r.prize_id WHERE r.hunt_id=$1 ORDER BY r.place`, [huntId]);
  const { rows: specialRows } = await client.query(`SELECT s.*, t.name AS type_name, t.metric, t.min_attempts, t.active,
      p.status AS prize_status, p.name AS prize_name, p.description AS prize_description, p.kind AS prize_kind
    FROM hunt_special_awards s LEFT JOIN special_award_types t ON t.key=s.definition_key LEFT JOIN prizes p ON p.id=s.prize_id
    WHERE s.hunt_id=$1 ORDER BY s.created_at, s.id`, [huntId]);
  const places: PlaceConfig[] = placeRows.map(row => ({ ...prizeSource(row), id: row.id, place: row.place }));
  const specials: SpecialConfig[] = specialRows.map(row => ({ ...prizeSource(row), id: row.id, typeKey: row.definition_key,
    typeName: row.type_name ?? row.definition_key, metric: row.active ? row.metric : null, minAttempts: row.min_attempts ?? 1,
    winners: row.winners ?? 1, eligibleTopPercent: row.eligible_top_percent ?? null }));
  const awards = allocatePrizes(ranked, places, specials);

  await client.query(`INSERT INTO hunt_results (hunt_id, competitor_kind, closed_reason, policy) VALUES ($1,$2,$3,$4)`,
    [huntId, kind, reason, ALLOCATION_POLICY]);
  for (const c of ranked) {
    await client.query(`INSERT INTO hunt_result_entries (hunt_id,rank,competitor_id,display_name,score,finished_at,team_correct,team_attempts,
      personal_correct,personal_attempts) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [huntId, c.rank, c.competitorId, c.displayName, c.score, c.finishedAt, c.teamCorrect, c.teamAttempts, c.personalCorrect, c.personalAttempts]);
    for (const id of c.memberIds) {
      await client.query('INSERT INTO hunt_result_members (hunt_id,competitor_id,participant_id,display_name) VALUES ($1,$2,$3,$4)',
        [huntId, c.competitorId, id, names.get(id) ?? 'Participant']);
    }
  }
  for (const a of awards) {
    await client.query(`INSERT INTO hunt_prize_awards (hunt_id,award_type,source_reward_id,slot,place,special_type_key,award_name,prize_id,
        prize_name,prize_description,prize_kind,distribution,units_per_recipient,units_total,status,status_reason,competitor_id,winner_name,
        winner_rank,winner_score,accuracy,logistics_method,logistics_instructions,reveal_order)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24)`,
    [huntId, a.awardType, a.sourceRewardId, a.slot, a.place, a.specialTypeKey, a.awardName, a.prizeId, a.prizeName, a.prizeDescription,
      a.prizeKind, a.distribution, a.quantity, a.unitsTotal, a.status, a.statusReason, a.competitorId, a.winnerName, a.winnerRank,
      a.winnerScore, a.accuracy, a.logisticsMethod, a.logisticsInstructions, a.revealOrder]);
  }
  return true;
}

async function access(huntId: string, user: IUser) {
  const { rows } = await pool.query(`SELECT h.id, h.name, h.status, (${closesAtSql()}) AS closes_at,
      (SELECT count(*) FROM hunt_participants p WHERE p.hunt_id=h.id)::int > 0
        AND NOT EXISTS (SELECT 1 FROM hunt_participants p WHERE p.hunt_id=h.id AND p.finished_at IS NULL) AS all_finished,
      (SELECT id FROM hunt_participants WHERE hunt_id=h.id AND user_id=$2) AS participant_id,
      EXISTS(SELECT 1 FROM hunt_roles WHERE hunt_id=h.id AND user_id=$2) AS staff,
      EXISTS(SELECT 1 FROM hunt_roles WHERE hunt_id=h.id AND user_id=$2 AND role='organizer') AS organizer
    FROM hunts h WHERE h.id=$1`, [huntId, user.id]);
  const admin = !user.isGuest && user.roles.includes('admin');
  const row = rows[0];
  if (!row || (!row.participant_id && !row.staff && !admin)) fail(404, 'not_found');
  return { ...row, admin, staff: row.staff || admin, manage: row.organizer || admin };
}

const ceremonyFor = (entries: number, awards: any[]) =>
  ceremonySchedule(entries, awards.filter(a => a.award_type === 'special' && a.status === 'awarded').map(a => a.id));

export const HuntResults = {
  finalize,

  /** Explicit close by the Hunt Organizer (or the Admin override path, which uses `finalize` in its own transaction). */
  async close(huntId: string, reason: CloseReason, actor: Actor | null) {
    return inTransaction(async client => {
      const hunt = (await client.query('SELECT status FROM hunts WHERE id=$1 FOR UPDATE', [huntId])).rows[0];
      if (!hunt) return null;
      if (!['active', 'paused'].includes(hunt.status)) return null;
      await client.query(`UPDATE hunts SET status='finished', updated_at=now() WHERE id=$1`, [huntId]);
      await finalize(client, huntId, reason);
      await Audit.record({ actor, action: 'hunt.results_locked', category: 'hunts', targetType: 'hunt', targetId: huntId,
        summary: 'Hunt closed: scores locked and prizes allocated', details: { transition: 'finish', reason } }, client);
      return true;
    });
  },

  /**
   * Closes an active Hunt whose scheduled time is over, and ranks a finished Hunt that has no saved results yet. Safe to
   * call on every read; the Hunt row lock makes concurrent calls rank once. "Everyone finished early" is not automatic:
   * a lone early finisher would otherwise close the Hunt before others join, so the Organizer closes it (see `view`).
   */
  async closeIfDue(huntId: string) {
    const { rows } = await pool.query(`SELECT h.status, (${closesAtSql()}) <= now() AS past_close,
        EXISTS(SELECT 1 FROM hunt_results r WHERE r.hunt_id=h.id) AS ranked
      FROM hunts h WHERE h.id=$1`, [huntId]);
    const h = rows[0];
    if (!h || h.ranked) return;
    const reason: CloseReason | null = h.status === 'finished' ? 'organizer'
      : h.status === 'active' && h.past_close ? 'schedule' : null;
    if (!reason) return;
    await inTransaction(async client => {
      const locked = (await client.query('SELECT status FROM hunts WHERE id=$1 FOR UPDATE', [huntId])).rows[0];
      if (locked.status === 'active') {
        await client.query(`UPDATE hunts SET status='finished', updated_at=now() WHERE id=$1`, [huntId]);
        await Audit.record({ actor: null, action: 'hunt.results_locked', category: 'hunts', targetType: 'hunt', targetId: huntId,
          summary: 'Hunt closed at its scheduled end', details: { transition: 'finish', reason } }, client);
      } else if (locked.status !== 'finished') return;
      await finalize(client, huntId, reason);
    });
  },

  /** Saved results for a participant, the Hunt's staff or Admin. Before close: only the countdown target. */
  async view(huntId: string, user: IUser) {
    await HuntResults.closeIfDue(huntId);
    const who = await access(huntId, user);
    const serverNow = new Date();
    const base = { huntId, huntName: who.name as string, huntStatus: who.status as string, closesAt: who.closes_at ?? null, serverNow };
    const result = (await pool.query('SELECT * FROM hunt_results WHERE hunt_id=$1', [huntId])).rows[0];
    // Everyone finished early: the Organizer may close now instead of waiting for the countdown.
    if (!result) return { ...base, ready: false as const, allFinished: !!who.all_finished, canManage: who.manage as boolean };
    const [{ rows: entries }, { rows: members }, { rows: awards }] = await Promise.all([
      pool.query('SELECT * FROM hunt_result_entries WHERE hunt_id=$1 ORDER BY rank', [huntId]),
      pool.query('SELECT * FROM hunt_result_members WHERE hunt_id=$1 ORDER BY display_name', [huntId]),
      pool.query('SELECT * FROM hunt_prize_awards WHERE hunt_id=$1 ORDER BY reveal_order', [huntId]),
    ]);
    const mine = members.find(m => m.participant_id === who.participant_id)?.competitor_id ?? null;
    const membersOf = (id: string) => members.filter(m => m.competitor_id === id).map(m => m.display_name as string);
    const accuracy = (value: unknown) => value == null ? null : Number(value);
    const publicAward = (a: any) => ({ id: a.id, awardType: a.award_type, place: a.place, specialTypeKey: a.special_type_key,
      awardName: a.award_name, prizeName: a.prize_name, prizeDescription: a.prize_description, prizeKind: a.prize_kind,
      distribution: a.distribution, unitsPerRecipient: a.units_per_recipient, winnerName: a.winner_name, winnerRank: a.winner_rank,
      winnerScore: a.winner_score, accuracy: accuracy(a.accuracy), isYou: !!mine && a.competitor_id === mine });
    const fullAward = (a: any) => ({ ...publicAward(a), status: a.status, statusReason: a.status_reason, unitsTotal: a.units_total,
      recipients: a.competitor_id ? membersOf(a.competitor_id) : [], logisticsMethod: a.logistics_method,
      logisticsInstructions: a.logistics_instructions, claimStatus: a.claim_status, claimUpdatedAt: a.claim_updated_at });
    const awarded = awards.filter(a => a.status === 'awarded');
    return {
      ...base, ready: true as const, competitorKind: result.competitor_kind, closedReason: result.closed_reason,
      lockedAt: result.locked_at, ceremonyStartsAt: result.ceremony_starts_at, ceremony: ceremonyFor(entries.length, awards),
      entries: entries.map(e => ({ rank: e.rank, competitorId: e.competitor_id, displayName: e.display_name, score: e.score,
        finishedAt: e.finished_at, members: result.competitor_kind === 'team' ? membersOf(e.competitor_id) : [],
        isYou: e.competitor_id === mine,
        placePrize: awarded.find(a => a.award_type === 'place' && a.competitor_id === e.competitor_id)?.prize_name ?? null })),
      awards: who.staff ? awards.map(fullAward) : awarded.map(publicAward),
      myAwards: mine ? awarded.filter(a => a.competitor_id === mine).map(fullAward) : [],
      canManage: who.manage,
    };
  },

  /** Organizer or Admin records how far a won prize has got to its winner. */
  async setClaimStatus(huntId: string, awardId: string, status: unknown, user: IUser) {
    if (!isClaimStatus(status)) fail(400, 'invalid_input');
    const who = await access(huntId, user);
    if (!who.manage) fail(403, 'forbidden');
    const { rows } = await pool.query(`UPDATE hunt_prize_awards SET claim_status=$3, claim_updated_at=now(), claim_updated_by_user_id=$4
      WHERE hunt_id=$1 AND id=$2 AND status='awarded' RETURNING id, claim_status, claim_updated_at`, [huntId, awardId, status, user.id]);
    if (!rows[0]) fail(404, 'not_found');
    return { id: rows[0].id, claimStatus: rows[0].claim_status, claimUpdatedAt: rows[0].claim_updated_at };
  },

  /** Admin: awarded prizes across Hunts, newest first. */
  async adminAwards(filter: { huntId?: string; claimStatus?: string }) {
    const { rows } = await pool.query(`SELECT a.*, h.name AS hunt_name, r.locked_at FROM hunt_prize_awards a
        JOIN hunts h ON h.id=a.hunt_id JOIN hunt_results r ON r.hunt_id=a.hunt_id
      WHERE ($1::uuid IS NULL OR a.hunt_id=$1) AND ($2::text IS NULL OR a.claim_status=$2)
      ORDER BY r.locked_at DESC, a.reveal_order LIMIT 500`, [filter.huntId ?? null, filter.claimStatus ?? null]);
    return rows.map(a => ({ id: a.id, huntId: a.hunt_id, huntName: a.hunt_name, lockedAt: a.locked_at, awardType: a.award_type,
      awardName: a.award_name, place: a.place, prizeId: a.prize_id, prizeName: a.prize_name, status: a.status, statusReason: a.status_reason,
      winnerName: a.winner_name, winnerRank: a.winner_rank, winnerScore: a.winner_score, accuracy: a.accuracy == null ? null : Number(a.accuracy),
      distribution: a.distribution, unitsTotal: a.units_total, logisticsMethod: a.logistics_method, claimStatus: a.claim_status }));
  },

  /** Scheduled close time for the play screen countdown. */
  async closesAt(client: Pick<PoolClient, 'query'>, huntId: string): Promise<Date | null> {
    const { rows } = await client.query(`SELECT (${closesAtSql()}) AS closes_at FROM hunts h WHERE h.id=$1`, [huntId]);
    return rows[0]?.closes_at ?? null;
  },
};
