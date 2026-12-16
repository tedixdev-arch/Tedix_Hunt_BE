import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import type { Migration } from '../db/migrations/types.js';
import { exerciseFixtures } from '../test/customExercises.js';

const testUrl = process.env.TEST_DATABASE_URL;
const suite = testUrl ? describe : describe.skip;
const databaseName = `formats_${randomUUID().replaceAll('-', '')}`;
const fixture = (type: string) => structuredClone(exerciseFixtures.find(e => e.type === type)!) as any;
const word = () => ({ ...fixture('scrambled-word'), interaction: { contributions: ['X1', 'X2', 'X3', 'X4'].map(t => ({ id: t.toLowerCase(), text: t })) }, answer: { word: 'X1X2X3X4', caseSensitive: false } });
const personal = { answerKeys: ['x'], correctAnswers: { x: '72' }, title: 'Predefined', prompt: 'Solve', successText: 'Yes', personalContribution: 'FICTIONAL', teamInstruction: 'TEAM TEXT' };
const content = {
  key: 'formats', version: 1, displayName: 'Formats', theme: 'T', mission: { name: 'M' }, scoring: { model: 'platform' },
  configuration: { normalCheckpointCount: 2, checkpointPositions: [1, 2].map(n => ({ checkpointNumber: n, name: `P${n}`, latitude: 46 + n / 100, longitude: 23, radiusMeters: 30 })),
    finishPoint: { name: 'F', latitude: 46.05, longitude: 23, radiusMeters: 30 } },
  checkpoints: [
    { checkpoint: 1, role: 'normal', customExercises: { personal: fixture('single-choice'), team: word() } },
    { checkpoint: 2, role: 'normal', ...personal, teamKind: 'scrambled-word', teamPrompt: 'Rearrange', teamAnswer: 'UNLOCKED', teamDisplay: 'LK / OD / CN / UE',
      publicContributions: ['Maya: LK', 'Liam: OD', 'You: CN', 'Zara: UE'] },
    { role: 'terminal', ...personal, customExercises: { team: fixture('shared-final-key') } },
  ],
};

suite('Team Hunters and Single Hunters against disposable PostgreSQL', () => {
  const admin = new Pool({ connectionString: testUrl });
  let db: Pool, appPool: Pool | undefined, created = false, org: string;
  let app: ReturnType<typeof import('../app.js').createApp>;
  let sign: typeof import('../lib/jwt.js').signJwt;
  const actors: Record<string, string> = {};
  const as = (who: string, r: request.Test) => r.set('Authorization', `Bearer ${sign({ sub: actors[who], type: 'access' })}`);
  const play = async (h: string, who: string) => (await as(who, request(app).get(`/api/hunts/${h}/participants/me/play`)).expect(200)).body;
  const arrive = async (h: string, who: string) => {
    const { current } = await play(h, who);
    return as(who, request(app).post(`/api/hunts/${h}/checkpoints/${current.checkpointId}/proximity`))
      .send({ latitude: current.navigation.target.latitude, longitude: current.navigation.target.longitude, accuracyMeters: 1, observedAt: new Date().toISOString() }).expect(200);
  };
  const submit = (h: string, who: string, cp: string, body: object) => as(who, request(app).post(`/api/hunts/${h}/checkpoints/${cp}/answer`)).send(body);
  const answer = async (h: string, who: string, body: object) => submit(h, who, (await play(h, who)).current.checkpointId, body);
  const join = (h: string, who: string) => db.query('INSERT INTO hunt_participants(hunt_id,user_id,joined_at) VALUES($1,$2,clock_timestamp())', [h, actors[who]]);
  const hunt = async (format: 'team' | 'solo', size: number | null, snapshot: object = content, status = 'active') => (await db.query(`INSERT INTO hunts
    (organization_id,created_by_user_id,name,status,template_key,template_version,template_snapshot,hunt_format,team_size,access_mode,capacity)
    VALUES($1,$2,'Formats',$5,'formats',1,$3,$4,$6,'invitation_only',100) RETURNING id`, [org, actors.organizer, snapshot, format, status, size])).rows[0].id as string;
  const status = (state: any) => Object.fromEntries(state.team.members.map((m: any) => [m.displayName, m.status]));
  const single = { stage: 'personal', response: { optionId: 'a' } }, predefined = { stage: 'personal', answers: { x: '72' } };
  const wordAnswer = { stage: 'team', response: { word: 'x1x2x3x4' } };

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE "${databaseName}"`); created = true;
    const url = new URL(testUrl!); url.pathname = `/${databaseName}`;
    db = new Pool({ connectionString: url.toString() });
    const client = await db.connect();
    try {
      await client.query(await readFile(new URL('../db/pre_migration_baseline.sql', import.meta.url), 'utf8'));
      const directory = new URL('../db/migrations/', import.meta.url), migrations: Migration[] = [];
      for (const f of (await readdir(directory)).filter(n => /^\d{3}_.*\.ts$/.test(n)).sort()) migrations.push((await import(new URL(f, directory).href)).default);
      await runMigrations(client, migrations);
    } finally { client.release(); }
    for (const who of ['organizer', 'ann', 'ben', 'cat', 'dan', 'eve', 'fay', 'gus']) {
      actors[who] = (await db.query(`INSERT INTO users(email,name,role) VALUES($1,$2,'participant') RETURNING id`, [`${who}@formats.invalid`, who])).rows[0].id;
      await db.query('INSERT INTO user_roles VALUES($1,$2)', [actors[who], who === 'organizer' ? 'organizer' : 'participant']);
    }
    org = (await db.query("INSERT INTO organizations(name,owner_id) VALUES('F',$1) RETURNING id", [actors.organizer])).rows[0].id;
    const { environment } = await import('../config/environment.js'); environment.databaseUrl = url.toString();
    appPool = (await import('../lib/postgres.js')).pool;
    app = (await import('../app.js')).createApp(); sign = (await import('../lib/jwt.js')).signJwt;
  }, 30000);
  afterAll(async () => {
    app?.locals.stopAbuseProtection?.(); await appPool?.end(); await db?.end();
    if (created) await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`); await admin.end();
  });

  const enter = async (h: string, ...who: string[]) => { for (const w of who) { await join(h, w); await play(h, w); } };
  const solve = async (h: string, who: string, body: object = single) => { await arrive(h, who); return (await answer(h, who, body)).body; };
  const keys = (state: any) => Object.fromEntries(state.team.members.map((m: any) => [m.displayName, m.key]));
  const teams = async (h: string) => (await db.query(`SELECT t.name, array_agg(m.slot ORDER BY m.slot) slots, t.formed_at IS NOT NULL formed FROM teams t JOIN team_members m ON m.team_id=t.id
    WHERE t.hunt_id=$1 GROUP BY t.id ORDER BY t.created_at`, [h])).rows;

  it('forms Teams on Personal completion, in order, and fills an incomplete last Team with Virtual Tedix', async () => {
    const h = await hunt('team', 2), who = ['ann', 'ben', 'cat', 'dan', 'eve'];
    await enter(h, ...who);
    expect(await teams(h)).toEqual([]); expect((await play(h, 'ann')).team).toBeUndefined();
    for (const w of who) await solve(h, w);
    expect(await teams(h)).toEqual([{ name: 'Team 1', slots: [1, 2], formed: true }, { name: 'Team 2', slots: [1, 2], formed: true }, { name: 'Team 3', slots: [1], formed: true }]);
    const eve = await play(h, 'eve');
    expect(eve.team).toMatchObject({ ready: true, openSlots: 0, members: [{ displayName: 'eve', virtual: false }, { displayName: 'Virtual Tedix', virtual: true, participantId: null }] });
    expect(Object.values(keys(eve)).join(' · ').split(' · ').sort()).toEqual(['X1', 'X2', 'X3', 'X4']);
    expect((await play(h, 'ann')).team.members.some((m: any) => m.virtual)).toBe(false);
    // Virtual Tedix is not an account, participant or leaderboard entry.
    expect((await db.query("SELECT 1 FROM users WHERE name='Virtual Tedix'")).rowCount).toBe(0);
    expect((await as('ann', request(app).get(`/api/hunts/${h}/leaderboard`))).body.entries).toHaveLength(5);
    // Another Team is invisible, and its answer changes nothing here.
    expect(JSON.stringify(await play(h, 'ann'))).not.toMatch(/"(cat|dan|eve)"/);
    await answer(h, 'cat', wordAnswer);
    expect((await play(h, 'ann'))).toMatchObject({ stage: 'team', team: { completed: false } });
    // A formed line-up never changes: a later participant starts a new Team, Eve keeps hers through the end.
    await enter(h, 'fay');
    expect((await play(h, 'eve')).team.members[1].displayName).toBe('Virtual Tedix');
    expect((await answer(h, 'eve', wordAnswer)).body).toMatchObject({ correct: true, checkpointCompleted: true });
    await solve(h, 'eve', predefined);
    expect(keys(await play(h, 'eve'))).toEqual({ eve: 'LK · CN', 'Virtual Tedix': 'OD · UE' });
  });

  it('never overfills a Team or shares a slot under concurrent completions', async () => {
    const h = await hunt('team', 3), who = ['ann', 'ben', 'cat', 'dan', 'eve', 'fay', 'gus'];
    await enter(h, ...who); for (const w of who) await arrive(h, w);
    const cp = (await play(h, 'ann')).current.checkpointId;
    await Promise.all(who.map(w => submit(h, w, cp, single)));
    expect((await teams(h)).map(t => t.slots)).toEqual([[1, 2, 3], [1, 2, 3], [1]]);
    const last = (await Promise.all(who.map(w => play(h, w)))).find(s => s.team.name === 'Team 3')!;
    expect(last.team.members.map((m: any) => m.virtual)).toEqual([false, true, true]);
    expect(new Set(last.team.members.map((m: any) => m.key)).size).toBe(3);
  });

  it('shows only the own key while waiting, then every key by owner; one answer moves the whole Team', async () => {
    const h = await hunt('team', 2);
    await enter(h, 'ann', 'ben');
    await solve(h, 'ann');
    let ann = await play(h, 'ann');
    const own = keys(ann).ann;
    expect(ann).toMatchObject({ stage: 'team', team: { ready: false, openSlots: 1, waitingFor: [] } });
    expect(own.split(' · ')).toHaveLength(2); expect(JSON.stringify(ann).match(/X[1-4]/g)).toHaveLength(2);
    expect(ann.current.teamExercise).toBeUndefined(); expect(ann.team.members).toHaveLength(1);
    // Personal alone never completes a Team checkpoint: nothing is completed, so no position is revealed for the map.
    expect(ann.history).toEqual([]); expect(ann.checkpoints.every((c: any) => !c.completed)).toBe(true);
    // Arrival is verified, so the checkpoint's coordinates are no longer sent.
    expect(ann.current.navigation.target).toBeNull();
    expect((await answer(h, 'ann', wordAnswer)).body).toEqual({ error: 'team_not_ready' });
    expect(JSON.stringify(await play(h, 'ben'))).not.toMatch(/X[1-4]/);
    await arrive(h, 'ben');
    const cp1 = ann.current.checkpointId;
    expect((await answer(h, 'ben', wordAnswer)).body).toEqual({ error: 'personal_stage_required' });
    expect((await answer(h, 'ben', single)).body.state.team.ready).toBe(true);
    ann = await play(h, 'ann');
    expect(keys(ann)).toEqual(keys(await play(h, 'ben'))); expect(keys(ann).ann).toBe(own);
    expect(Object.values(keys(ann)).join(' · ').split(' · ').sort()).toEqual(['X1', 'X2', 'X3', 'X4']);
    expect(ann.current.teamExercise.interaction.contributions).toHaveLength(4);
    // Leaving and re-joining returns to the same Team, slot and keys.
    await as('ann', request(app).post(`/api/hunts/${h}/participants/enroll`)).send({}).expect(200);
    expect(keys(await play(h, 'ann'))).toEqual(keys(ann));

    expect((await answer(h, 'ben', { stage: 'team', response: { word: 'nope' } })).body.correct).toBe(false);
    expect((await play(h, 'ann')).team.attempts).toBe(1);
    const both = await Promise.all([submit(h, 'ann', cp1, wordAnswer), submit(h, 'ben', cp1, wordAnswer)]);
    expect(both.map(r => r.status).sort()).toEqual([200, 409]);
    expect(both.find(r => r.status === 409)!.body).toEqual({ error: 'stage_already_solved' });
    for (const w of ['ann', 'ben']) {
      const s = await play(h, w);
      expect(s).toMatchObject({ stage: 'navigate', current: { ordinal: 2 } });
      expect(s.history[0]).toMatchObject({ checkpointId: cp1, teamAnswer: 'x1x2x3x4' }); expect(['ann', 'ben']).toContain(s.history[0].submittedBy);
      // Only the completed checkpoint carries a map position; the unlocked next one stays a navigation target.
      expect(s.history.map((x: any) => x.position)).toEqual([{ latitude: 46.01, longitude: 23 }]);
      expect(s.current.navigation.target).toEqual({ latitude: 46.02, longitude: 23, radiusMeters: 30 });
      expect(s.score).toBe((await play(h, 'ann')).score);
    }
    expect((await db.query('SELECT count(*)::int n FROM team_checkpoint_progress WHERE hunt_id=$1 AND solved_at IS NOT NULL', [h])).rows[0].n).toBe(1);

    // Checkpoint 2, predefined content, same Team and slots: fictional names and the full list never leak.
    expect((await solve(h, 'ann', predefined)).reveal).toEqual({ successText: 'Yes' });
    ann = await play(h, 'ann');
    expect(ann.team.waitingFor).toEqual(['ben']); expect(status(ann)).toEqual({ ann: 'ready', ben: 'on_the_way' });
    expect(keys(ann)).toEqual({ ann: 'LK · CN', ben: null });
    expect(JSON.stringify(ann)).not.toMatch(/Maya|OD|UE"|FICTIONAL|Rearrange/);
    await solve(h, 'ben', predefined);
    expect(keys(await play(h, 'ann'))).toEqual({ ann: 'LK · CN', ben: 'OD · UE' });
    expect((await answer(h, 'ben', { stage: 'team', answer: 'unlocked' })).body).toMatchObject({ correct: true, checkpointCompleted: true });
    await solve(h, 'ann', predefined); await solve(h, 'ben', predefined);
    expect((await answer(h, 'ann', { stage: 'team', response: { code: '2301', order: ['b', 'a'] } })).body.state.stage).toBe('finished');
    const ben = await play(h, 'ben');
    expect(ben.stage).toBe('finished'); expect(ben.finishedAt).not.toBeNull(); expect(ben.history[2].teamAnswer).toBe('2301');
  });

  it('does not wait for a blocked teammate, who catches up without resubmitting', async () => {
    const h = await hunt('team', 2);
    await enter(h, 'ann', 'dan'); await solve(h, 'ann'); await solve(h, 'dan'); await answer(h, 'ann', wordAnswer);
    await db.query("UPDATE users SET account_status='blocked' WHERE id=$1", [actors.dan]);
    await solve(h, 'ann', predefined);
    expect((await answer(h, 'ann', { stage: 'team', answer: 'unlocked' })).body.checkpointCompleted).toBe(true);
    await db.query("UPDATE users SET account_status='active' WHERE id=$1", [actors.dan]);
    expect(await solve(h, 'dan', predefined)).toMatchObject({ checkpointCompleted: true, state: { current: { ordinal: 3 } } });
  });

  it('a Team Hunters Hunt whose template has only Personal challenges forms no Teams and never waits', async () => {
    const strip = ({ teamKind, teamPrompt, teamAnswer, teamDisplay, publicContributions, customExercises, ...rest }: any) =>
      ({ ...rest, ...(customExercises?.personal ? { customExercises: { personal: customExercises.personal } } : {}) });
    const h = await hunt('team', 2, { ...content, checkpoints: content.checkpoints.map(strip) });
    await enter(h, 'ann', 'ben');
    for (const body of [single, predefined, predefined]) expect(await solve(h, 'ann', body)).toMatchObject({ correct: true, checkpointCompleted: true });
    const s = await play(h, 'ann');
    expect(s.stage).toBe('finished'); expect(s.team).toBeUndefined(); expect(await teams(h)).toEqual([]);
  });

  it('Single Hunters: Personal only, no Team data, and no Team submission through the API', async () => {
    const h = await hunt('solo', null);
    await join(h, 'ann');
    for (const body of [single, predefined, predefined]) {
      await arrive(h, 'ann');
      const s = await play(h, 'ann');
      expect(s).toMatchObject({ format: 'solo', stage: 'personal' }); expect(s.team).toBeUndefined();
      expect(s.current.navigation.target).toBeNull();
      expect(JSON.stringify(s)).not.toMatch(/teamExercise|X[1-4]|Maya|TEAM TEXT|UNLOCKED/);
      expect((await answer(h, 'ann', wordAnswer)).body).toEqual({ error: 'stage_unavailable' });
      const r = (await answer(h, 'ann', body)).body;
      expect(r).toMatchObject({ correct: true, checkpointCompleted: true }); expect(JSON.stringify(r)).not.toContain('FICTIONAL');
      // Personal alone unlocks the next checkpoint for Single Hunters; every completed checkpoint has its position.
      expect(r.state.history.map((x: any) => x.position.latitude)).toEqual([46.01, 46.02, 46.05].slice(0, r.state.history.length));
    }
    expect((await play(h, 'ann')).stage).toBe('finished');
    expect((await db.query('SELECT 1 FROM teams WHERE hunt_id=$1', [h])).rowCount).toBe(0);
  });

  it('Single Hunters already past the Personal stage before this rule move straight on', async () => {
    const h = await hunt('solo', null);
    await join(h, 'ben'); await arrive(h, 'ben');
    const cp = (await play(h, 'ben')).current.checkpointId;
    await db.query('INSERT INTO participant_checkpoint_progress(hunt_id,participant_id,checkpoint_id,personal_attempts,personal_solved_at) SELECT $1,id,$2,1,now() FROM hunt_participants WHERE hunt_id=$1', [h, cp]);
    expect(await play(h, 'ben')).toMatchObject({ stage: 'navigate', current: { ordinal: 2 } });
  });

  it('refuses to publish a Single Hunters Hunt with a Team-only checkpoint', async () => {
    const { validateHuntForPublish } = await import('../domain/huntReadiness.js');
    const teamOnly = { ...content, checkpoints: [content.checkpoints[0], content.checkpoints[1], { role: 'terminal', customExercises: { team: word() } }] };
    const messages = (format: string) => validateHuntForPublish({ format, templateSnapshot: teamOnly } as any).issues.map(i => i.message).join();
    expect(messages('solo')).toContain('Team-only checkpoint'); expect(messages('team')).not.toContain('Team-only checkpoint');
  });
});
