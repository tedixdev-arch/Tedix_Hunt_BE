import type { PoolClient } from 'pg';
import { pool } from '../lib/postgres.js';
import { fail } from '../domain/participantAccess.js';
import {
  checkPersonalAnswer, checkTeamAnswer, checkpointEntry, missionDto, navigationDto, personalChallengeDto,
  personalRevealDto, scoringPolicy, teamChallengeDto, teamRevealDto, GAMEPLAY_POLICY_REVISION,
} from '../domain/gameplay.js';
import { ParticipantAccess, type ParticipantHuntContext } from './ParticipantAccess.js';
import { checkCustomAnswer, customExerciseDto, customRevealDto, validCustomResponse } from '../domain/customGameplay.js';
import { custom, stagesOf, type StageSource } from '../domain/checkpointStages.js';
import { answerText, clueText, customClues, dealKeys, VIRTUAL_MEMBER } from '../domain/teamClues.js';
import { Team } from './Team.js';
import { publicSettings, setting } from '../domain/platformSettings.js';
import { closesAtSql } from '../domain/prizes.js';

interface ProgressRow {
  checkpoint_id: string; personal_attempts: number; team_attempts: number;
  personal_solved_at: Date | null; team_solved_at: Date | null; completed_at: Date | null;
}

const progressFor = async (client: PoolClient, participantId: string) => {
  const { rows } = await client.query<ProgressRow>('SELECT * FROM participant_checkpoint_progress WHERE participant_id=$1', [participantId]);
  return new Map(rows.map(row => [row.checkpoint_id, row]));
};

const scoreFor = async (client: Pick<PoolClient, 'query'>, participantId: string) => {
  const { rows } = await client.query('SELECT COALESCE(sum(points),0)::int AS total FROM participant_score_events WHERE participant_id=$1', [participantId]);
  return rows[0].total as number;
};

const award = (client: PoolClient, huntId: string, participantId: string, checkpointId: string | null,
  category: string, points: number, eventKey: string) => points === 0 ? Promise.resolve() : client.query(
  `INSERT INTO participant_score_events(hunt_id,participant_id,checkpoint_id,category,points,event_key)
   VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(participant_id,event_key) DO NOTHING`,
  [huntId, participantId, checkpointId, category, points, eventKey]);

const displayName = (row: { name: string | null; email: string | null; is_guest: boolean }, index: number) =>
  row.name?.trim() || (row.email ? row.email.split('@')[0] : `${row.is_guest ? 'Guest' : 'Player'} ${index + 1}`);

/** Ranking: score descending, then earliest finish, then earliest join. Shared by Participants and Organizers. */
export const leaderboardRows = async (client: Pick<PoolClient, 'query'>, huntId: string) => {
  const { rows: hunts } = await client.query('SELECT template_snapshot FROM hunts WHERE id=$1', [huntId]);
  const starting = scoringPolicy(hunts[0]?.template_snapshot).startingScore;
  const { rows } = await client.query(`SELECT hp.id, hp.joined_at, hp.started_at, hp.finished_at, hp.last_activity_at,
      u.name, u.email, u.is_guest,
      COALESCE((SELECT sum(points) FROM participant_score_events e WHERE e.participant_id=hp.id),0)::int AS points,
      (SELECT count(*) FROM participant_checkpoint_progress p WHERE p.participant_id=hp.id AND p.completed_at IS NOT NULL)::int AS completed,
      (SELECT count(*) FROM hunt_checkpoint_identities c WHERE c.hunt_id=hp.hunt_id)::int AS total
    FROM hunt_participants hp JOIN users u ON u.id=hp.user_id WHERE hp.hunt_id=$1 ORDER BY hp.joined_at`, [huntId]);
  const named = rows.map((row, index) => ({ ...row, displayName: displayName(row, index), score: starting + row.points }));
  named.sort((a, b) => b.score - a.score
    || (a.finished_at && b.finished_at ? a.finished_at - b.finished_at : a.finished_at ? -1 : b.finished_at ? 1 : 0)
    || a.joined_at - b.joined_at);
  return named.map((row, index) => ({ ...row, rank: index + 1 }));
};

/** Narrative around a custom Personal exercise; the predefined prompt/answers it replaces are not sent. */
const storyOnly = (entry: Record<string, any>) => {
  const story: Record<string, unknown> = { ...personalChallengeDto(entry), answerKeys: [] as string[] };
  for (const key of ['kind', 'title', 'label', 'prompt', 'mistakeSegments']) delete story[key];
  return story;
};
const personalReveal = (source: StageSource, entry: Record<string, any>) => custom(source) ? customRevealDto(source) : personalRevealDto(entry);
/** Predefined reveals carry the fictional "You" contribution; real Teams get dealt clues and Single Hunters have none. */
const formatReveal = (source: StageSource, entry: Record<string, any>, format: unknown) => {
  const reveal: Record<string, unknown> = { ...personalReveal(source, entry) };
  if (format === 'team' || format === 'solo') { delete reveal.personalContribution; delete reveal.personalMask; }
  return reveal;
};
const teamReveal = (source: StageSource, entry: Record<string, any>) => custom(source)
  ? { storySuccess: source.feedback?.correct ?? (typeof entry.storySuccess === 'string' ? entry.storySuccess : undefined), teamAnswer: null }
  : teamRevealDto(entry);

/** Judges one stage against its own source; a body shaped for the other source is invalid input. */
function judge(source: StageSource, entry: Record<string, any>, stage: 'personal' | 'team',
  body: { answers?: Record<string, string>; answer?: string; response?: Record<string, unknown> }) {
  if (custom(source)) {
    if (!validCustomResponse(source.type, body.response)) return fail(400, 'invalid_input');
    return checkCustomAnswer(source, body.response);
  }
  if (body.response !== undefined) return fail(400, 'invalid_input');
  return stage === 'personal' ? checkPersonalAnswer(entry, body.answers ?? {}) : checkTeamAnswer(entry, body.answer ?? '');
}

function currentCheckpoint(context: ParticipantHuntContext) {
  return context.checkpoints.find(c => !c.gameplayCompleted) ?? null;
}

type Scope = { hunt: Record<string, any>; participant: Record<string, any>; execution: Record<string, any> };
interface TeamMemberRow {
  slot: number; participant_id: string; displayName: string; counted: boolean; verified: boolean; personal_solved: boolean; completed: boolean;
}
/** `open`: slots still reserved for joined participants; other unfilled slots belong to Virtual Tedix. */
interface TeamContext { id: string; name: string; size: number; open: number; members: TeamMemberRow[]; results: Map<string, any> }

/** The participant's Team with each member's standing at one checkpoint. Null outside Team Hunters. */
async function loadTeam(client: PoolClient, scope: Scope, checkpointId: string | null): Promise<TeamContext | null> {
  if (scope.hunt.hunt_format !== 'team') return null;
  const { rows: teams } = await client.query(`SELECT t.id, t.name FROM teams t JOIN team_members m ON m.team_id=t.id
    WHERE m.hunt_id=$1 AND m.hunt_participant_id=$2`, [scope.hunt.id, scope.participant.id]);
  if (!teams[0]) return null;
  const open = await Team.openSlots(client, scope.hunt as { id: string; team_size: number | null }, teams[0].id);
  // Members joined by finishing a Personal challenge; only a blocked or retired account is no longer waited for.
  const { rows } = await client.query(`SELECT m.slot, hp.id AS participant_id, u.name, u.email, u.is_guest, hp.position,
      u.account_status='active' AS counted,
      COALESCE(a.state='proximity_verified', false) AS verified, p.personal_solved_at IS NOT NULL AS personal_solved, p.completed_at IS NOT NULL AS completed
    FROM team_members m JOIN (SELECT *, row_number() OVER (ORDER BY joined_at, id)::int - 1 AS position FROM hunt_participants WHERE hunt_id=$1) hp ON hp.id=m.hunt_participant_id
    JOIN users u ON u.id=hp.user_id
    LEFT JOIN participant_checkpoint_access a ON a.participant_id=hp.id AND a.checkpoint_id=$3
    LEFT JOIN participant_checkpoint_progress p ON p.participant_id=hp.id AND p.checkpoint_id=$3
    WHERE m.team_id=$2 ORDER BY m.slot`, [scope.hunt.id, teams[0].id, checkpointId]);
  const { rows: results } = await client.query('SELECT * FROM team_checkpoint_progress WHERE team_id=$1', [teams[0].id]);
  return { ...teams[0], open, size: Math.max((scope.hunt.team_size as number | null) ?? 4, rows.length), members: rows.map(row => ({ ...row, displayName: displayName(row, row.position) })),
    results: new Map(results.map(row => [row.checkpoint_id, row])) };
}

/** Ready for the Team Challenge: checked in here, and the Personal challenge (when there is one) solved. */
const memberReady = (member: TeamMemberRow, personal: StageSource) => member.completed || (member.verified && (!personal || member.personal_solved));
const teamWaitingFor = (team: TeamContext, personal: StageSource) => team.members.filter(m => m.counted && !memberReady(m, personal));
const teamReady = (team: TeamContext, personal: StageSource) => team.open === 0 && teamWaitingFor(team, personal).length === 0
  && team.members.some(m => m.counted && memberReady(m, personal));

/** Joins a Team at the first checkpoint with a Team challenge, once this participant finished the Personal part. */
async function joinTeam(context: ParticipantHuntContext, client: PoolClient, scope: Scope) {
  const current = currentCheckpoint(context);
  if (scope.hunt.hunt_format !== 'team' || context.huntStatus !== 'active' || !current || current.accessState !== 'proximity_verified') return;
  const stages = stagesOf(checkpointEntry(scope.execution, context.checkpoints.indexOf(current) + 1), 'team');
  if (!stages.team) return;
  if (stages.personal && !(await progressFor(client, scope.participant.id)).get(current.checkpointId)?.personal_solved_at) return;
  await Team.ensureMembership(client, scope.hunt as { id: string; team_size: number | null }, scope.participant.id);
}

/** Marks a checkpoint complete for one participant and opens the next one. Awards are idempotent by event key. */
async function completeCheckpoint(client: PoolClient, scope: Scope, participantId: string, context: ParticipantHuntContext,
  checkpointId: string, entry: Record<string, any>, teamSolved: boolean) {
  const huntId = scope.hunt.id as string, index = context.checkpoints.findIndex(c => c.checkpointId === checkpointId);
  const policy = scoringPolicy(scope.execution);
  if (teamSolved) {
    const authored = typeof entry.checkpoint === 'number' ? entry.checkpoint : index + 1;
    if (context.checkpoints[index].kind === 'finish') await award(client, huntId, participantId, checkpointId, 'finish_puzzle', policy.finishPointPuzzle, `${checkpointId}:finish`);
    else if (policy.teamEligible(authored)) await award(client, huntId, participantId, checkpointId, 'team_solved', policy.solvedTeamChallenge, `${checkpointId}:team`);
  }
  await client.query(`INSERT INTO participant_checkpoint_progress(hunt_id,participant_id,checkpoint_id,team_solved_at,completed_at)
    VALUES($1,$2,$3,CASE WHEN $4 THEN now() END,now()) ON CONFLICT(participant_id,checkpoint_id) DO UPDATE
    SET completed_at=COALESCE(participant_checkpoint_progress.completed_at, now()),
      team_solved_at=COALESCE(participant_checkpoint_progress.team_solved_at, EXCLUDED.team_solved_at)`, [huntId, participantId, checkpointId, teamSolved]);
  const next = context.checkpoints[index + 1];
  if (next) {
    await client.query(`UPDATE participant_checkpoint_access SET state='eligible_for_proximity'
      WHERE participant_id=$1 AND checkpoint_id=$2 AND state='not_yet_accessible'`, [participantId, next.checkpointId]);
  } else {
    await award(client, huntId, participantId, null, 'mission_completion', policy.missionCompletion, 'mission-completion');
    await client.query('UPDATE hunt_participants SET finished_at=COALESCE(finished_at, now()) WHERE id=$1', [participantId]);
  }
}

/** The in-memory view after completeCheckpoint, for the state returned by the same request. */
function afterCompletion(context: ParticipantHuntContext, scope: Scope, checkpointId: string): [ParticipantHuntContext, Scope] {
  const index = context.checkpoints.findIndex(c => c.checkpointId === checkpointId);
  return [{ ...context, checkpoints: context.checkpoints.map((c, i) => i === index ? { ...c, gameplayCompleted: true, mayAccessGameplay: false }
    : i === index + 1 && c.accessState === 'not_yet_accessible' ? { ...c, accessState: 'eligible_for_proximity' as const } : c) },
  context.checkpoints[index + 1] ? scope : { ...scope, participant: { ...scope.participant, finished_at: scope.participant.finished_at ?? new Date() } }];
}

/**
 * Catches a participant up when nothing is left for them to do at the current checkpoint: their Personal challenge is
 * solved and the format has no Team stage, or their Team already answered it (their account was blocked at the time).
 */
async function settle(context: ParticipantHuntContext, client: PoolClient, scope: Scope): Promise<[ParticipantHuntContext, Scope]> {
  await joinTeam(context, client, scope);
  const format = scope.hunt.hunt_format, current = currentCheckpoint(context);
  if ((format !== 'team' && format !== 'solo') || context.huntStatus !== 'active' || !current || current.accessState !== 'proximity_verified') return [context, scope];
  const entry = checkpointEntry(scope.execution, context.checkpoints.indexOf(current) + 1);
  const stages = stagesOf(entry, format);
  if (!entry || (!stages.personal && !stages.team)) return [context, scope];
  const row = (await progressFor(client, scope.participant.id)).get(current.checkpointId);
  if (stages.personal && !row?.personal_solved_at) return [context, scope];
  const team = stages.team ? await loadTeam(client, scope, current.checkpointId) : null;
  if (stages.team && !team?.results.get(current.checkpointId)?.solved_at) return [context, scope];
  await completeCheckpoint(client, scope, scope.participant.id, context, current.checkpointId, entry, !!stages.team);
  return afterCompletion(context, scope, current.checkpointId);
}

/**
 * Shared Team status. Until every slot is ready a member receives only their own contributor key and no Team
 * challenge; then the challenge and all keys, by owner. Only this Team's data is ever loaded.
 */
function teamDto(team: TeamContext, scope: Scope, context: ParticipantHuntContext, entry: Record<string, any> | null, checkpointId: string | null) {
  const stages = stagesOf(entry, 'team');
  const me = team.members.find(m => m.participant_id === scope.participant.id);
  const ready = teamReady(team, stages.personal);
  const result = checkpointId ? team.results.get(checkpointId) : undefined;
  const exercise = custom(stages.team) ? customExerciseDto(stages.team, `${team.id}:${checkpointId}`) : null;
  const keys = dealKeys(team.size, custom(stages.team) ? customClues(stages.team, exercise!.interaction)
    : stages.team && entry ? teamChallengeDto(entry).publicContributions.map(clueText) : []);
  const mayRead = context.huntStatus === 'active' && !!me && memberReady(me, stages.personal);
  let content: Record<string, unknown> = {};
  if (stages.team && entry && mayRead && ready) {
    if (exercise) content = { teamExercise: exercise };
    else {
      const dto: ReturnType<typeof teamChallengeDto> & { personalMask?: unknown } = teamChallengeDto(entry);
      delete dto.personalMask;
      // teamDisplay repeats every contribution, except for clue-synthesis where it is the answer pattern.
      if (entry.teamKind !== 'clue-synthesis') delete dto.teamDisplay;
      content = { team: { ...dto, publicContributions: entry.teamKind === 'filter-noise' ? dto.publicContributions : dto.publicContributions.map(clueText) } };
    }
  }
  const virtual = team.size - team.members.length - team.open;
  const key = (slot: number, own: boolean) => mayRead && stages.team && (ready || own) ? keys[slot - 1] ?? null : null;
  return { content, status: {
    id: team.id, name: team.name, size: team.size, hasTeamChallenge: !!stages.team,
    ready, waitingFor: teamWaitingFor(team, stages.personal).map(m => m.displayName), openSlots: team.open,
    attempts: result?.attempts ?? 0, completed: !!result?.solved_at,
    members: [...team.members.map(m => ({
      participantId: m.participant_id as string | null, displayName: m.displayName, isYou: m === me, virtual: false, personalCompleted: m.personal_solved || m.completed,
      status: m.completed ? 'completed' : memberReady(m, stages.personal) ? 'ready' : m.verified ? 'working' : 'on_the_way',
      key: key(m.slot, m === me),
    })), ...Array.from({ length: virtual }, (_, i) => ({
      participantId: null, displayName: VIRTUAL_MEMBER, isYou: false, virtual: true, personalCompleted: false, status: 'ready',
      key: key(team.members.length + team.open + i + 1, false),
    }))],
  } };
}

async function buildState(context: ParticipantHuntContext, points: Map<string, any>, client: PoolClient, scope: Scope) {
  await joinTeam(context, client, scope);
  const format = scope.hunt.hunt_format;
  const progress = await progressFor(client, scope.participant.id);
  const policy = scoringPolicy(scope.execution);
  const current = currentCheckpoint(context);
  const ordinalOf = (id: string) => context.checkpoints.findIndex(c => c.checkpointId === id) + 1;
  const team = await loadTeam(client, scope, current?.checkpointId ?? null);
  const shared = team && teamDto(team, scope, context, current ? checkpointEntry(scope.execution, ordinalOf(current.checkpointId)) : null, current?.checkpointId ?? null);
  let stage: 'navigate' | 'personal' | 'team' | 'finished' | 'waiting' = 'finished';
  let detail: Record<string, unknown> | null = null;
  if (current) {
    const ordinal = ordinalOf(current.checkpointId);
    const entry = checkpointEntry(scope.execution, ordinal);
    const row = progress.get(current.checkpointId);
    const stages = stagesOf(entry, format);
    const playable = !!entry && !!(stages.personal || stages.team);
    if (context.huntStatus !== 'active') stage = 'waiting';
    else if (current.accessState !== 'proximity_verified') stage = 'navigate';
    else if (!playable || (stages.personal && !row?.personal_solved_at)) stage = 'personal';
    else stage = 'team';
    const seed = `${scope.participant.id}:${current.checkpointId}`;
    detail = {
      checkpointId: current.checkpointId, ordinal, kind: current.kind,
      // Coordinates only while the participant is finding this checkpoint (client-side proximity hint). They are
      // not needed once arrival is verified or while the Hunt is waiting/paused, so they are not sent then.
      navigation: navigationDto(scope.execution, ordinal, stage === 'navigate' ? points.get(current.checkpointId)?.point ?? null : null),
      ...(stage === 'personal' || stage === 'team') && playable && entry ? {
        story: (() => {
          const story: Record<string, unknown> = stages.personal === 'predefined' ? personalChallengeDto(entry) : storyOnly(entry);
          if (format === 'solo') delete story.teamInstruction;
          return story;
        })(),
        personalAttempts: row?.personal_attempts ?? 0,
        ...(stage === 'personal' && custom(stages.personal) ? { personalExercise: customExerciseDto(stages.personal, seed) } : {}),
        ...(stage === 'team' ? {
          ...(stages.personal ? { personalReveal: formatReveal(stages.personal, entry, format) } : {}),
          ...(shared ? shared.content : custom(stages.team) ? { teamExercise: customExerciseDto(stages.team, seed) } : { team: teamChallengeDto(entry) }),
          teamAttempts: shared ? shared.status.attempts : row?.team_attempts ?? 0,
        } : {}),
      } : {},
      playable,
    };
  }
  const history = context.checkpoints.filter(c => c.gameplayCompleted).map(c => {
    const entry = checkpointEntry(scope.execution, ordinalOf(c.checkpointId)) ?? {};
    const stages = stagesOf(entry, format);
    const result = team?.results.get(c.checkpointId);
    // Completed checkpoints only (this list is filtered above): the participant already found them, so the map may
    // show them. The unlocked next checkpoint's position stays in `current.navigation.target`, never here.
    const point = points.get(c.checkpointId)?.point ?? null;
    return { checkpointId: c.checkpointId, ordinal: ordinalOf(c.checkpointId), kind: c.kind,
      location: typeof entry.location === 'string' ? entry.location : null,
      position: point ? { latitude: point.latitude, longitude: point.longitude } : null,
      storyObjective: typeof entry.storyObjective === 'string' ? entry.storyObjective : null,
      ...(stages.team ? teamReveal(stages.team, entry)
        : { storySuccess: custom(stages.personal) ? stages.personal.feedback?.correct ?? null : typeof entry.successText === 'string' ? entry.successText : null }),
      ...(result?.solved_at ? { teamAnswer: result.submitted_answer as string,
        submittedBy: team!.members.find(m => m.participant_id === result.solved_by_participant_id)?.displayName ?? null } : {}),
      completedAt: progress.get(c.checkpointId)?.completed_at ?? null };
  });
  return {
    huntId: context.huntId, participantId: context.participantId, huntName: scope.hunt.name as string,
    huntStatus: context.huntStatus, policyRevision: GAMEPLAY_POLICY_REVISION,
    mission: missionDto(scope.execution),
    score: policy.startingScore + await scoreFor(client, scope.participant.id),
    startedAt: scope.participant.started_at ?? null, finishedAt: scope.participant.finished_at ?? null,
    durationMinutes: scope.hunt.duration_minutes ?? null,
    // Early finishers count down to this; at close the backend locks scores and ranks (see HuntResults).
    closesAt: (await client.query(`SELECT (${closesAtSql()}) AS closes_at FROM hunts h WHERE h.id=$1`, [scope.hunt.id])).rows[0]?.closes_at ?? null,
    checkpoints: context.checkpoints.map(c => ({ checkpointId: c.checkpointId, ordinal: ordinalOf(c.checkpointId), kind: c.kind,
      accessState: c.accessState, completed: c.gameplayCompleted })),
    format: format === 'team' || format === 'solo' ? format as 'team' | 'solo' : null,
    stage, current: detail, history,
    ...(shared ? { team: shared.status } : {}),
    safety: { emergencyNumber: publicSettings()['safety.emergencyNumber'] as string, notice: publicSettings()['safety.participantNotice'] as string },
  };
}

export const Gameplay = {
  state: (huntId: string, userId: string) => ParticipantAccess.withExecution(huntId, userId, async (initial, points, client, scope) => {
    const [context, settled] = await settle(initial, client, scope);
    return buildState(context, points, client, settled);
  }),

  answer: (huntId: string, userId: string, checkpointId: string, body: { stage: 'personal' | 'team'; answers?: Record<string, string>; answer?: string; response?: Record<string, unknown> }) =>
    ParticipantAccess.withExecution(huntId, userId, async (initial, points, client, initialScope) => {
      if (initial.huntStatus !== 'active') return fail(409, 'invalid_hunt_state');
      const format = initialScope.hunt.hunt_format;
      if (format === 'solo' && body.stage === 'team') return fail(409, 'stage_unavailable');
      const before = await loadTeam(client, initialScope, checkpointId);
      // The Hunt row lock serializes teammates: whoever answers second sees the first result here.
      if (body.stage === 'team' && before?.results.get(checkpointId)?.solved_at) return fail(409, 'stage_already_solved');
      const [context, scope] = await settle(initial, client, initialScope);
      const team = await loadTeam(client, scope, checkpointId);
      const current = currentCheckpoint(context);
      if (!current || current.checkpointId !== checkpointId) return fail(409, 'checkpoint_not_current');
      if (current.accessState !== 'proximity_verified') return fail(409, 'checkpoint_not_verified');
      const ordinal = context.checkpoints.findIndex(c => c.checkpointId === checkpointId) + 1;
      const entry = checkpointEntry(scope.execution, ordinal);
      const stages = stagesOf(entry, format);
      if (!entry || (!stages.personal && !stages.team)) return fail(422, 'challenge_unsupported');
      const participantId = scope.participant.id as string;
      await client.query(`INSERT INTO participant_checkpoint_progress(hunt_id,participant_id,checkpoint_id) VALUES($1,$2,$3)
        ON CONFLICT DO NOTHING`, [huntId, participantId, checkpointId]);
      const { rows } = await client.query<ProgressRow>('SELECT * FROM participant_checkpoint_progress WHERE participant_id=$1 AND checkpoint_id=$2 FOR UPDATE', [participantId, checkpointId]);
      const row = rows[0];
      const policy = scoringPolicy(scope.execution);
      const authored = typeof entry.checkpoint === 'number' ? entry.checkpoint : ordinal;
      const teamStage = !!stages.team;
      let correct: boolean;
      if (body.stage === 'personal') {
        if (!stages.personal) return fail(409, 'stage_unavailable');
        if (row.personal_solved_at) return fail(409, 'stage_already_solved');
        correct = judge(stages.personal, entry, 'personal', body);
        const attempt = row.personal_attempts + 1;
        await client.query('UPDATE participant_checkpoint_progress SET personal_attempts=$3, personal_solved_at=CASE WHEN $4 THEN now() ELSE personal_solved_at END WHERE participant_id=$1 AND checkpoint_id=$2',
          [participantId, checkpointId, attempt, correct]);
        if (!correct) await award(client, huntId, participantId, checkpointId, 'failed_attempt', policy.failedVerifiedAttempt, `${checkpointId}:personal-fail:${attempt}`);
        else {
          await award(client, huntId, participantId, checkpointId, 'personal_solved', policy.personalSolved, `${checkpointId}:personal`);
          if (attempt === 1 && policy.firstAttemptEligible(authored)) await award(client, huntId, participantId, checkpointId, 'first_attempt_bonus', policy.firstAttemptAccuracyBonus, `${checkpointId}:first-attempt`);
        }
      } else {
        if (!teamStage) return fail(409, 'stage_unavailable');
        if (stages.personal && !row.personal_solved_at) return fail(409, 'personal_stage_required');
        if (row.team_solved_at) return fail(409, 'stage_already_solved');
        if (format === 'team' && !(team && teamReady(team, stages.personal))) return fail(409, 'team_not_ready');
        correct = judge(stages.team, entry, 'team', body);
        if (team) await client.query(`INSERT INTO team_checkpoint_progress(hunt_id,team_id,checkpoint_id,attempts,solved_at,solved_by_participant_id,submitted_answer)
          VALUES($1,$2,$3,1,CASE WHEN $4 THEN now() END,CASE WHEN $4 THEN $5::uuid END,CASE WHEN $4 THEN $6::text END) ON CONFLICT(team_id,checkpoint_id) DO UPDATE
          SET attempts=team_checkpoint_progress.attempts+1, solved_at=EXCLUDED.solved_at,
            solved_by_participant_id=EXCLUDED.solved_by_participant_id, submitted_answer=EXCLUDED.submitted_answer
          WHERE team_checkpoint_progress.solved_at IS NULL`,
        [huntId, team.id, checkpointId, correct, participantId, stages.team ? answerText(stages.team, body) : '']);
        await client.query('UPDATE participant_checkpoint_progress SET team_attempts=team_attempts+1, team_solved_at=CASE WHEN $3 THEN now() ELSE team_solved_at END WHERE participant_id=$1 AND checkpoint_id=$2',
          [participantId, checkpointId, correct]);
      }
      await client.query('UPDATE hunt_participants SET last_activity_at=now(), started_at=COALESCE(started_at, now()) WHERE id=$1', [participantId]);
      await client.query('INSERT INTO participant_challenge_attempts(hunt_id,participant_id,checkpoint_id,stage,correct) VALUES($1,$2,$3,$4,$5)',
        [huntId, participantId, checkpointId, body.stage, correct]);
      // A late member whose Team already answered here finishes with their own Personal challenge.
      const teamSolved = body.stage === 'team' ? correct : teamStage && !!team?.results.get(checkpointId)?.solved_at;
      const completes = correct && (body.stage === 'team' || !teamStage || teamSolved);
      if (completes) {
        // One accepted Team answer completes the checkpoint for every ready member and opens the next one for all.
        const members = body.stage === 'team' && team ? team.members.filter(m => m.participant_id !== participantId && m.counted && !m.completed).map(m => m.participant_id) : [];
        for (const id of [participantId, ...members]) await completeCheckpoint(client, scope, id, context, checkpointId, entry, teamSolved);
      }
      const [refreshed, nextScope] = completes ? afterCompletion(context, scope, checkpointId) : [context, scope];
      return {
        correct, stage: body.stage, checkpointCompleted: completes,
        ...(correct && body.stage === 'personal' ? { reveal: formatReveal(stages.personal, entry, format) } : {}),
        ...(correct && body.stage === 'team' ? { reveal: { ...teamReveal(stages.team, entry), ...(team ? { teamAnswer: answerText(stages.team!, body) } : {}) } } : {}),
        state: await buildState(refreshed, points, client, nextScope),
      };
    }),

  requestHelp: (huntId: string, userId: string, kind: 'help' | 'emergency', message: string) =>
    ParticipantAccess.withExecution(huntId, userId, async (_context, _points, client, scope) => {
      const { rows } = await client.query(`INSERT INTO hunt_help_requests(hunt_id,participant_id,kind,message) VALUES($1,$2,$3,$4)
        RETURNING id, kind, message, status, created_at`, [huntId, scope.participant.id, kind, message]);
      return { id: rows[0].id, kind: rows[0].kind, message: rows[0].message, status: rows[0].status, createdAt: rows[0].created_at };
    }),

  async leaderboard(huntId: string, userId: string) {
    const { rows } = await pool.query(`SELECT
      EXISTS(SELECT 1 FROM hunt_participants WHERE hunt_id=$1 AND user_id=$2) AS member,
      EXISTS(SELECT 1 FROM hunt_roles WHERE hunt_id=$1 AND user_id=$2) AS staff`, [huntId, userId]);
    if (!rows[0].member && !rows[0].staff) return fail(404, 'not_found');
    const board = await leaderboardRows(pool, huntId);
    const { rows: me } = await pool.query('SELECT id FROM hunt_participants WHERE hunt_id=$1 AND user_id=$2', [huntId, userId]);
    return { huntId, entries: board.map(row => ({ rank: row.rank, displayName: row.displayName, score: row.score,
      checkpointsCompleted: row.completed, checkpointsTotal: row.total, finishedAt: row.finished_at, isYou: row.id === me[0]?.id })) };
  },

  /** Organizer/supervisor live view. Never includes answers or private challenge content. */
  async monitor(huntId: string) {
    const { rows: hunts } = await pool.query("SELECT id, name, status, capacity, duration_minutes, to_char(start_date,'YYYY-MM-DD') AS start_date, start_time, timezone FROM hunts WHERE id=$1", [huntId]);
    if (!hunts[0]) return fail(404, 'not_found');
    const board = await leaderboardRows(pool, huntId);
    const { rows: current } = await pool.query(`SELECT DISTINCT ON (a.participant_id) a.participant_id, c.id AS checkpoint_id, c.ordinal, c.kind, a.state
      FROM participant_checkpoint_access a JOIN hunt_checkpoint_identities c ON c.id=a.checkpoint_id
      LEFT JOIN participant_checkpoint_progress p ON p.participant_id=a.participant_id AND p.checkpoint_id=a.checkpoint_id
      WHERE a.hunt_id=$1 AND p.completed_at IS NULL ORDER BY a.participant_id, c.ordinal`, [huntId]);
    const currentBy = new Map(current.map(row => [row.participant_id, row]));
    const { rows: help } = await pool.query(`SELECT r.id, r.participant_id, r.kind, r.message, r.status, r.created_at, r.resolved_at
      FROM hunt_help_requests r WHERE r.hunt_id=$1 ORDER BY (r.status='open') DESC, r.created_at DESC LIMIT 100`, [huntId]);
    const { rows: activity } = await pool.query(`SELECT a.participant_id, a.stage, a.correct, a.created_at, c.ordinal
      FROM participant_challenge_attempts a JOIN hunt_checkpoint_identities c ON c.id=a.checkpoint_id
      WHERE a.hunt_id=$1 ORDER BY a.created_at DESC LIMIT 30`, [huntId]);
    const names = new Map(board.map(row => [row.id, row.displayName]));
    return {
      hunt: { id: hunts[0].id, name: hunts[0].name, status: hunts[0].status, capacity: hunts[0].capacity, durationMinutes: hunts[0].duration_minutes,
        startDate: hunts[0].start_date, startTime: hunts[0].start_time, timezone: hunts[0].timezone },
      settings: { organizerCheckInEnabled: setting<boolean>('gameplay.organizerCheckInEnabled') },
      totals: { participants: board.length, started: board.filter(r => r.started_at).length, finished: board.filter(r => r.finished_at).length,
        openHelpRequests: help.filter(r => r.status === 'open').length },
      participants: board.map(row => {
        const now = currentBy.get(row.id);
        return { participantId: row.id, displayName: row.displayName, rank: row.rank, score: row.score, joinedAt: row.joined_at,
          startedAt: row.started_at, finishedAt: row.finished_at, lastActivityAt: row.last_activity_at,
          checkpointsCompleted: row.completed, checkpointsTotal: row.total,
          current: now ? { checkpointId: now.checkpoint_id, ordinal: now.ordinal, kind: now.kind, accessState: now.state } : null };
      }),
      helpRequests: help.map(r => ({ id: r.id, participantId: r.participant_id, displayName: names.get(r.participant_id) ?? 'Participant',
        kind: r.kind, message: r.message, status: r.status, createdAt: r.created_at, resolvedAt: r.resolved_at })),
      activity: activity.map(a => ({ participantId: a.participant_id, displayName: names.get(a.participant_id) ?? 'Participant',
        ordinal: a.ordinal, stage: a.stage, correct: a.correct, at: a.created_at })),
    };
  },

  /** D6 pilot fallback: an assigned Organizer confirms arrival when GPS is unavailable or unreliable. Audited by user ID. */
  async checkIn(huntId: string, participantId: string, checkpointId: string, organizerUserId: string) {
    if (!setting<boolean>('gameplay.organizerCheckInEnabled')) return fail(403, 'organizer_check_in_disabled');
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const { rows: hunts } = await client.query('SELECT status FROM hunts WHERE id=$1 FOR UPDATE', [huntId]);
      if (!hunts[0]) return fail(404, 'not_found');
      if (hunts[0].status !== 'active') return fail(409, 'invalid_hunt_state');
      const { rowCount } = await client.query(`UPDATE participant_checkpoint_access SET state='proximity_verified', verified_at=now(), observed_at=now(),
        accuracy_meters=0, distance_meters=0, policy_revision='organizer-check-in', granted_by_user_id=$4
        WHERE hunt_id=$1 AND participant_id=$2 AND checkpoint_id=$3 AND state='eligible_for_proximity'`, [huntId, participantId, checkpointId, organizerUserId]);
      if (!rowCount) return fail(409, 'checkpoint_not_eligible');
      await client.query('COMMIT');
      return { participantId, checkpointId, accessState: 'proximity_verified' };
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  },

  async resolveHelp(huntId: string, requestId: string, userId: string) {
    const { rows } = await pool.query(`UPDATE hunt_help_requests SET status='resolved', resolved_at=now(), resolved_by_user_id=$3
      WHERE hunt_id=$1 AND id=$2 AND status='open' RETURNING id, status, resolved_at`, [huntId, requestId, userId]);
    return rows[0] ? { id: rows[0].id, status: rows[0].status, resolvedAt: rows[0].resolved_at } : fail(404, 'not_found');
  },

  /** Platform-wide help requests (open first) for the Admin Safety Alerts view, optionally for one Hunt. */
  async openAlerts(huntId?: string) {
    const { rows } = await pool.query(`SELECT r.id, r.hunt_id, h.name AS hunt_name, r.kind, r.message, r.status, r.created_at, r.resolved_at,
        COALESCE(NULLIF(trim(u.name),''), split_part(u.email,'@',1), 'Participant') AS display_name
      FROM hunt_help_requests r JOIN hunts h ON h.id=r.hunt_id JOIN hunt_participants hp ON hp.id=r.participant_id JOIN users u ON u.id=hp.user_id
      WHERE ($1::uuid IS NULL OR r.hunt_id=$1::uuid)
      ORDER BY (r.status='open') DESC, r.created_at DESC LIMIT 200`, [huntId ?? null]);
    return rows.map(r => ({ id: r.id, huntId: r.hunt_id, huntName: r.hunt_name, displayName: r.display_name, kind: r.kind,
      message: r.message, status: r.status, createdAt: r.created_at, resolvedAt: r.resolved_at }));
  },
};
