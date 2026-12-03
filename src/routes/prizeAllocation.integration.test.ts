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
const databaseName = `prizes_${randomUUID().replaceAll('-', '')}`;
const fixture = (type: string) => structuredClone(exerciseFixtures.find(e => e.type === type)!);
const snapshot = {
  key: 'prize-play', version: 1, displayName: 'Prize play', theme: 'Numbers', mission: { name: 'Win', briefing: 'Go!' }, scoring: { model: 'platform' },
  configuration: { normalCheckpointCount: 1, checkpointPositions: [{ checkpointNumber: 1, name: 'Point 1', latitude: 46, longitude: 23, radiusMeters: 30 }],
    finishPoint: { name: 'Finish', latitude: 46, longitude: 23, radiusMeters: 30 } },
  checkpoints: [
    { checkpoint: 1, role: 'normal', storyObjective: 'Pick', customExercises: { personal: fixture('single-choice'), team: fixture('scrambled-word') } },
    { role: 'terminal', storySuccess: 'Done', customExercises: { personal: fixture('single-choice'), team: fixture('distributed-information') } },
  ],
};

suite('Prize inventory, Hunt prize configuration and allocation against disposable PostgreSQL', () => {
  const admin = new Pool({ connectionString: testUrl });
  let db: Pool, appPool: Pool | undefined, created = false;
  let app: ReturnType<typeof import('../app.js').createApp>;
  let sign: typeof import('../lib/jwt.js').signJwt;
  const actors: Record<string, string> = {};
  const orgs: Record<string, string> = {};
  const prizes: Record<string, string> = {};
  let solo: string, team: string;
  const as = (who: string, r: request.Test) => r.set('Authorization', `Bearer ${sign({ sub: actors[who], type: 'access' })}`);
  const newHunt = async (name: string, format: 'solo' | 'team', org = orgs.school) => {
    const id = (await db.query(`INSERT INTO hunts (organization_id,created_by_user_id,name,status,country,region,city,start_date,start_time,timezone,
        duration_minutes,capacity,contact_name,template_key,template_version,template_snapshot,hunt_format,team_size,access_mode,difficulty,checkpoint_order)
      VALUES ($1,$2,$3,'draft','Romania','Cluj','Cluj-Napoca','2027-05-01','10:00','Europe/Bucharest',90,30,'Olga','prize-play',1,$4,$5,$6,'invitation_only','easy','recommended')
      RETURNING id`, [org, actors.organizer, name, snapshot, format, format === 'team' ? 4 : null])).rows[0].id;
    await db.query(`INSERT INTO hunt_roles VALUES ($1,$2,'organizer')`, [id, org === orgs.school ? actors.organizer : actors.agency]);
    return id;
  };
  const reward = (hunt: string, path: string, body: object, who = 'organizer') => as(who, request(app).post(`/api/hunts/${hunt}/rewards/${path}`)).send(body);
  const inventory = (prizeId: string, extra: object = {}) => ({ provider: 'inventory', kind: 'physical', prizeId, quantity: 1, ...extra });

  beforeAll(async () => {
    await admin.query(`CREATE DATABASE "${databaseName}"`); created = true;
    const url = new URL(testUrl!); url.pathname = `/${databaseName}`;
    db = new Pool({ connectionString: url.toString() });
    const client = await db.connect();
    try {
      await client.query(await readFile(new URL('../db/pre_migration_baseline.sql', import.meta.url), 'utf8'));
      const directory = new URL('../db/migrations/', import.meta.url);
      const migrations: Migration[] = [];
      for (const f of (await readdir(directory)).filter(n => /^\d{3}_.*\.ts$/.test(n)).sort()) migrations.push((await import(new URL(f, directory).href)).default);
      await runMigrations(client, migrations);
    } finally { client.release(); }
    for (const [who, role] of [['admin', 'admin'], ['organizer', 'organizer'], ['agency', 'organizer'], ['p1', 'participant'], ['p2', 'participant'],
      ['p3', 'participant'], ['t1', 'participant'], ['t2', 'participant'], ['t3', 'participant'], ['t4', 'participant']]) {
      actors[who] = (await db.query(`INSERT INTO users(email,role,name) VALUES($1,'participant',$2) RETURNING id`, [`${who}@prizes.invalid`, who.toUpperCase()])).rows[0].id;
      await db.query('INSERT INTO user_roles VALUES($1,$2)', [actors[who], role]);
    }
    orgs.school = (await db.query("INSERT INTO organizations(name,owner_id) VALUES('School No. 7',$1) RETURNING id", [actors.organizer])).rows[0].id;
    orgs.agency = (await db.query("INSERT INTO organizations(name,owner_id) VALUES('ABC Tourism',$1) RETURNING id", [actors.agency])).rows[0].id;
    solo = await newHunt('Solo prizes', 'solo');
    team = await newHunt('Team prizes', 'team');
    const { environment } = await import('../config/environment.js'); environment.databaseUrl = url.toString();
    appPool = (await import('../lib/postgres.js')).pool;
    app = (await import('../app.js')).createApp(); sign = (await import('../lib/jwt.js')).signJwt;
  }, 30000);
  afterAll(async () => {
    app?.locals.stopAbuseProtection?.(); await appPool?.end(); await db?.end();
    if (created) await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`); await admin.end();
  });

  it('lets Admin run the General pool and Organizers only their own Dedicated prizes', async () => {
    prizes.tablet = (await as('admin', request(app).post('/api/prizes')).send({ pool: 'general', name: 'Tablet', kind: 'physical', quantityTotal: 2 }).expect(201)).body.id;
    await as('organizer', request(app).post('/api/prizes')).send({ pool: 'general', name: 'Mine', kind: 'physical', quantityTotal: 1 }).expect(403, { error: 'general_pool_admin_only' });
    await as('organizer', request(app).post('/api/prizes')).send({ pool: 'dedicated', name: 'Hijack', kind: 'physical', quantityTotal: 1,
      ownerOrganizationId: orgs.school, scope: { organizationId: orgs.agency } }).expect(403, { error: 'forbidden_scope' });
    await as('p1', request(app).get('/api/prizes')).expect(403);
    const books = (await as('organizer', request(app).post('/api/prizes')).send({ pool: 'dedicated', name: 'Books', kind: 'physical', quantityTotal: 9,
      ownerOrganizationId: orgs.school, scope: { city: 'Cluj-Napoca' } }).expect(201)).body;
    prizes.books = books.id;
    expect(books).toMatchObject({ pool: 'dedicated', ownerOrganizationId: orgs.school, scope: { city: 'Cluj-Napoca' }, quantityAvailable: 9, canManage: true });
    // Admin dedicated prize for Cluj-Napoca + ABC Tourism only.
    prizes.agency = (await as('admin', request(app).post('/api/prizes')).send({ pool: 'dedicated', name: 'Opera tickets', kind: 'physical', quantityTotal: 10,
      scope: { city: 'Cluj-Napoca', organizationId: orgs.agency } }).expect(201)).body.id;
    prizes.badge = (await as('admin', request(app).post('/api/prizes')).send({ pool: 'general', name: 'Badge', kind: 'virtual', quantityTotal: 50 }).expect(201)).body.id;

    const agencyView = (await as('agency', request(app).get('/api/prizes')).expect(200)).body.map((p: any) => p.name);
    expect(agencyView).toEqual(expect.arrayContaining(['Tablet', 'Opera tickets', 'Badge']));
    expect(agencyView).not.toContain('Books');
    const forSolo = (await as('organizer', request(app).get(`/api/prizes?huntId=${solo}`)).expect(200)).body.map((p: any) => p.name);
    expect(forSolo.sort()).toEqual(['Badge', 'Books', 'Tablet']);
    await as('agency', request(app).get(`/api/prizes?huntId=${solo}`)).expect(403);
  });

  it('configures place and Special Awards from inventory without overallocating stock', async () => {
    await reward(solo, 'leaderboard', { place: 1, ...inventory(prizes.tablet), logisticsMethod: 'organization_pickup', logisticsInstructions: 'School office, Monday' }).expect(201);
    await reward(solo, 'leaderboard', { place: 2, ...inventory(prizes.books, { quantity: 2 }) }).expect(201);
    await reward(solo, 'leaderboard', { place: 3, ...inventory(prizes.agency) }).expect(409, { error: 'prize_not_available' });
    const special = (await reward(solo, 'special', { definitionKey: 'personal-precision', ...inventory(prizes.tablet), logisticsMethod: 'delivery' }).expect(201)).body;
    expect(special).toMatchObject({ provider: 'inventory', name: 'Tablet', winners: 1, prizeId: prizes.tablet });
    // Both Tablets are now reserved by this draft.
    await reward(team, 'leaderboard', { place: 1, ...inventory(prizes.tablet) }).expect(409, { error: 'prize_quantity_insufficient' });
    await reward(solo, 'special', { definitionKey: 'everyone-contributed', provider: 'organizer', kind: 'physical', name: 'Cake', quantity: 1 }).expect(400);
    // Team Hunt: 2 units per member, 4 slots, 2 winners → 16 Books reserved; only 7 left after the solo Hunt.
    await reward(team, 'special', { definitionKey: 'team-precision', ...inventory(prizes.books, { quantity: 2, distribution: 'per_member', winners: 2 }) })
      .expect(409, { error: 'prize_quantity_insufficient' });
    await reward(team, 'leaderboard', { place: 1, ...inventory(prizes.books, { distribution: 'per_member' }) }).expect(201);
    await reward(team, 'special', { definitionKey: 'team-precision', ...inventory(prizes.badge, { distribution: 'shared' }) }, 'admin').expect(201);
    const books = (await as('organizer', request(app).get('/api/prizes')).expect(200)).body.find((p: any) => p.id === prizes.books);
    expect(books).toMatchObject({ quantityUsed: 6, quantityAvailable: 3 });
    await as('organizer', request(app).patch(`/api/prizes/${prizes.books}`)).send({ quantityTotal: 4 }).expect(409, { error: 'quantity_below_committed' });
  });

  it('blocks inappropriate prizes for Admin only and refuses to publish a Hunt that still uses one', async () => {
    await as('organizer', request(app).post(`/api/prizes/${prizes.books}/status`)).send({ action: 'block', reason: 'x' }).expect(403);
    await as('admin', request(app).post(`/api/prizes/${prizes.books}/status`)).send({ action: 'block' }).expect(400);
    await as('admin', request(app).post(`/api/prizes/${prizes.books}/status`)).send({ action: 'block', reason: 'Not suitable' }).expect(200);
    const blocked = await as('organizer', request(app).post(`/api/hunts/${solo}/publish`)).expect(422);
    expect(blocked.body.issues).toEqual([{ section: 'options', field: 'rewards', message: 'Replace the blocked prize "Books" in Rewards' }]);
    await as('admin', request(app).post(`/api/prizes/${prizes.books}/status`)).send({ action: 'unblock' }).expect(200);
    // The owner can lock (stop new configurations) and unlock their prize.
    await as('organizer', request(app).post(`/api/prizes/${prizes.books}/status`)).send({ action: 'lock' }).expect(200);
    await as('organizer', request(app).post(`/api/prizes/${prizes.books}/status`)).send({ action: 'unlock' }).expect(200);
  });

  it('locks scores at close, ranks, allocates once and never gives one winner two prizes', async () => {
    await as('organizer', request(app).post(`/api/hunts/${solo}/publish`)).expect(200);
    await as('organizer', request(app).post(`/api/hunts/${solo}/start`)).expect(200);
    expect((await db.query('SELECT started_at FROM hunts WHERE id=$1', [solo])).rows[0].started_at).not.toBeNull();
    const participants: Record<string, string> = {};
    for (const [who, minutes] of [['p1', 30], ['p2', 20], ['p3', null]] as const) {
      participants[who] = (await db.query('INSERT INTO hunt_participants(hunt_id,user_id,finished_at) VALUES($1,$2,$3) RETURNING id',
        [solo, actors[who], minutes ? new Date(Date.now() - minutes * 60000) : null])).rows[0].id;
    }
    await as('p3', request(app).get(`/api/hunts/${solo}/participants/me/play`)).expect(200); // creates the checkpoint identities
    const checkpoint = (await db.query('SELECT id FROM hunt_checkpoint_identities WHERE hunt_id=$1 ORDER BY ordinal LIMIT 1', [solo])).rows[0].id;
    for (const [who, points, correct, attempts] of [['p1', 300, 3, 3], ['p2', 200, 1, 2], ['p3', 100, 2, 2]] as const) {
      await db.query(`INSERT INTO participant_score_events(hunt_id,participant_id,category,points,event_key) VALUES($1,$2,'personal_solved',$3,'seed')`, [solo, participants[who], points]);
      for (let i = 0; i < attempts; i++) {
        await db.query(`INSERT INTO participant_challenge_attempts(hunt_id,participant_id,checkpoint_id,stage,correct) VALUES($1,$2,$3,'personal',$4)`,
          [solo, participants[who], checkpoint, i < correct]);
      }
    }
    const before = (await as('p1', request(app).get(`/api/hunts/${solo}/results`)).expect(200)).body;
    expect(before).toMatchObject({ ready: false, huntStatus: 'active' });
    expect(before.closesAt).toBeTruthy();

    await as('organizer', request(app).post(`/api/hunts/${solo}/finish`)).expect(200);
    await as('organizer', request(app).post(`/api/hunts/${solo}/finish`)).expect(409);
    const p1 = (await as('p1', request(app).get(`/api/hunts/${solo}/results`)).expect(200)).body;
    expect(p1).toMatchObject({ ready: true, competitorKind: 'participant', closedReason: 'organizer' });
    expect(p1.entries.map((e: any) => [e.rank, e.displayName, e.score, e.isYou, e.placePrize])).toEqual([
      [1, 'P1', expect.any(Number), true, 'Tablet'], [2, 'P2', expect.any(Number), false, 'Books'], [3, 'P3', expect.any(Number), false, null]]);
    // P1 has the best personal accuracy but already won 1st place: the Special Award goes to P3 (2/2), not P2 (1/2).
    expect(p1.awards.map((a: any) => [a.awardName, a.winnerName, a.accuracy])).toEqual([
      ['1st place', 'P1', null], ['2nd place', 'P2', null], ['Personal Challenge Accuracy', 'P3', 1]]);
    expect(p1.awards[0]).not.toHaveProperty('logisticsInstructions');
    expect(p1.myAwards).toEqual([expect.objectContaining({ prizeName: 'Tablet', logisticsMethod: 'organization_pickup',
      logisticsInstructions: 'School office, Monday', claimStatus: 'pending' })]);
    expect(p1.ceremony.steps.filter((s: any) => s.type !== 'intro' && s.type !== 'countdown').map((s: any) => [s.type, s.rank ?? 'special', s.at]))
      .toEqual([['place', 3, 10], ['place', 2, 15], ['place', 1, 20], ['special', 'special', 25], ['final', 'special', 30]]);

    // Saved results never change: late score events, a second close and later reads give the same allocation.
    await db.query(`INSERT INTO participant_score_events(hunt_id,participant_id,category,points,event_key) VALUES($1,$2,'personal_solved',999,'late')`, [solo, participants.p3]);
    const again = (await as('p3', request(app).get(`/api/hunts/${solo}/results`)).expect(200)).body;
    expect(again.entries.map((e: any) => [e.displayName, e.score])).toEqual(p1.entries.map((e: any) => [e.displayName, e.score]));
    expect(again.ceremonyStartsAt).toBe(p1.ceremonyStartsAt);
    expect(again.myAwards[0]).toMatchObject({ awardName: 'Personal Challenge Accuracy', logisticsMethod: 'delivery' });
    await as('p1', request(app).get(`/api/hunts/${solo}/participants/me/play`)).expect(409, { error: 'invalid_hunt_state' });

    // Stock: two Tablets awarded, the reservation became the award.
    const tablet = (await as('admin', request(app).get('/api/prizes')).expect(200)).body.find((p: any) => p.id === prizes.tablet);
    expect(tablet).toMatchObject({ quantityUsed: 2, quantityAvailable: 0 });

    const award = p1.myAwards[0].id;
    await as('p1', request(app).patch(`/api/hunts/${solo}/results/awards/${award}`)).send({ claimStatus: 'handed_over' }).expect(403);
    await as('organizer', request(app).patch(`/api/hunts/${solo}/results/awards/${award}`)).send({ claimStatus: 'shipped' }).expect(400);
    await as('organizer', request(app).patch(`/api/hunts/${solo}/results/awards/${award}`)).send({ claimStatus: 'handed_over' }).expect(200);
    const staff = (await as('organizer', request(app).get(`/api/hunts/${solo}/results`)).expect(200)).body;
    expect(staff.canManage).toBe(true);
    expect(staff.awards[0]).toMatchObject({ claimStatus: 'handed_over', recipients: ['P1'] });
    const all = (await as('admin', request(app).get(`/api/admin/prize-awards?huntId=${solo}`)).expect(200)).body;
    expect(all).toHaveLength(3);
    await as('organizer', request(app).get('/api/admin/prize-awards')).expect(403);
    await as('t1', request(app).get(`/api/hunts/${solo}/results`)).expect(404);
  });

  it('ranks Teams, counts per-member units and lets the Organizer close once every participant finished', async () => {
    const published = await as('organizer', request(app).post(`/api/hunts/${team}/publish`));
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    await as('organizer', request(app).post(`/api/hunts/${team}/start`)).expect(200);
    const ids: Record<string, string> = {};
    for (const who of ['t1', 't2', 't3', 't4']) {
      ids[who] = (await db.query('INSERT INTO hunt_participants(hunt_id,user_id) VALUES($1,$2) RETURNING id', [team, actors[who]])).rows[0].id;
    }
    const teamA = (await db.query(`INSERT INTO teams(hunt_id,name,formed_at) VALUES($1,'Team 1',now()) RETURNING id`, [team])).rows[0].id;
    const teamB = (await db.query(`INSERT INTO teams(hunt_id,name,formed_at) VALUES($1,'Team 2',now()) RETURNING id`, [team])).rows[0].id;
    for (const [who, t, slot] of [['t1', teamA, 1], ['t2', teamA, 2], ['t3', teamB, 1], ['t4', teamB, 2]] as const) {
      await db.query('INSERT INTO team_members(hunt_id,team_id,hunt_participant_id,slot) VALUES($1,$2,$3,$4)', [team, t, ids[who], slot]);
    }
    await as('t1', request(app).get(`/api/hunts/${team}/participants/me/play`)).expect(200);
    const checkpoint = (await db.query('SELECT id FROM hunt_checkpoint_identities WHERE hunt_id=$1 ORDER BY ordinal LIMIT 1', [team])).rows[0].id;
    for (const [who, points] of [['t1', 100], ['t2', 120], ['t3', 50], ['t4', 70]] as const) {
      await db.query(`INSERT INTO participant_score_events(hunt_id,participant_id,category,points,event_key) VALUES($1,$2,'team_solved',$3,'seed')`, [team, ids[who], points]);
    }
    await db.query(`INSERT INTO participant_challenge_attempts(hunt_id,participant_id,checkpoint_id,stage,correct) VALUES($1,$2,$3,'team',true)`, [team, ids.t3, checkpoint]);
    // Everyone finished before the scheduled end: the Organizer is told and may close early; nothing closes by itself.
    await db.query('UPDATE hunt_participants SET finished_at=now() WHERE hunt_id=$1', [team]);
    expect((await as('organizer', request(app).get(`/api/hunts/${team}/results`)).expect(200)).body).toMatchObject({ ready: false, allFinished: true, canManage: true });
    expect((await as('t1', request(app).get(`/api/hunts/${team}/results`)).expect(200)).body).toMatchObject({ ready: false, canManage: false });
    await as('organizer', request(app).post(`/api/hunts/${team}/finish`)).expect(200);
    const results = (await as('t1', request(app).get(`/api/hunts/${team}/results`)).expect(200)).body;
    expect(results).toMatchObject({ ready: true, competitorKind: 'team', closedReason: 'organizer', huntStatus: 'finished' });
    expect(results.entries.map((e: any) => [e.rank, e.displayName, e.members, e.isYou])).toEqual([
      [1, 'Team 1', ['T1', 'T2'], true], [2, 'Team 2', ['T3', 'T4'], false]]);
    expect(results.myAwards[0]).toMatchObject({ prizeName: 'Books', distribution: 'per_member', unitsPerRecipient: 1, unitsTotal: 2, recipients: ['T1', 'T2'] });
    expect(results.awards.find((a: any) => a.awardType === 'special')).toMatchObject({ winnerName: 'Team 2', prizeName: 'Badge', accuracy: 1 });
    // Reserved 4 (team size) per member, awarded 2 real members: the unused units return to stock.
    const books = (await as('organizer', request(app).get('/api/prizes')).expect(200)).body.find((p: any) => p.id === prizes.books);
    expect(books).toMatchObject({ quantityUsed: 4, quantityAvailable: 5 });
  });

  it('closes an active Hunt by itself once its scheduled time is over', async () => {
    const late = await newHunt('Late', 'solo');
    await db.query(`UPDATE hunts SET status='active', started_at=now() - interval '2 hours' WHERE id=$1`, [late]);
    await db.query('INSERT INTO hunt_participants(hunt_id,user_id) VALUES($1,$2)', [late, actors.p1]);
    await as('p1', request(app).get(`/api/hunts/${late}/participants/me/play`)).expect(409, { error: 'invalid_hunt_state' });
    expect((await as('p1', request(app).get(`/api/hunts/${late}/results`)).expect(200)).body).toMatchObject({ ready: true, closedReason: 'schedule', huntStatus: 'finished' });
  });

  it('lets Admin manage Special Award types; Organizers only see the active ones', async () => {
    await as('organizer', request(app).get('/api/admin/special-award-types')).expect(403);
    await as('admin', request(app).post('/api/admin/special-award-types')).send({ key: 'team-precision', name: 'x', scope: 'team', metric: 'team_accuracy' }).expect(409);
    await as('admin', request(app).post('/api/admin/special-award-types')).send({ key: 'sharp-team', name: 'Sharp Team', scope: 'team', metric: 'team_accuracy', minAttempts: 3 }).expect(201);
    await as('admin', request(app).patch('/api/admin/special-award-types/everyone-contributed')).send({ active: true }).expect(409, { error: 'award_type_needs_metric' });
    await as('admin', request(app).patch('/api/admin/special-award-types/sharp-team')).send({ active: false }).expect(200);
    const options = (await as('organizer', request(app).get('/api/reward-options')).expect(200)).body;
    expect(options.specialAwardDefinitions.map((d: any) => d.key).sort()).toEqual(['personal-precision', 'team-precision']);
    expect(options.logisticsMethods.map((m: any) => m.key)).toContain('digital');
  });
});
