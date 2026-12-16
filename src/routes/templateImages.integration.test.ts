import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Pool } from 'pg';
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { runMigrations } from '../db/migrate.js';
import type { Migration } from '../db/migrations/types.js';

const testUrl = process.env.TEST_DATABASE_URL;
const suite = testUrl ? describe : describe.skip;
const databaseName = `images_${randomUUID().replaceAll('-', '')}`;
// Smallest valid-looking PNG / JPEG byte prefixes; only the signature is inspected.
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest-of-png')]);
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('rest-of-jpeg')]);
const personal = (x: string) => ({ answerKeys: ['x'], correctAnswers: { x }, title: 'Solve', prompt: 'Solve' });

suite('Landmark reference images against disposable PostgreSQL', () => {
  const admin = new Pool({ connectionString: testUrl });
  let db: Pool, appPool: Pool | undefined, created = false, org: string;
  let app: ReturnType<typeof import('../app.js').createApp>;
  let sign: typeof import('../lib/jwt.js').signJwt;
  const actors: Record<string, string> = {};
  const as = (who: string, r: request.Test) => r.set('Authorization', `Bearer ${sign({ sub: actors[who], type: 'access' })}`);
  const upload = (who: string, type: string, body: Buffer) => as(who, request(app).post('/api/creator/images')).set('Content-Type', type).send(body);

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
    for (const [who, role] of [['creator', 'creator'], ['organizer', 'organizer'], ['ann', 'participant']]) {
      actors[who] = (await db.query(`INSERT INTO users(email,name,role) VALUES($1,$2,$3) RETURNING id`, [`${who}@images.invalid`, who, role])).rows[0].id;
      await db.query('INSERT INTO user_roles VALUES($1,$2)', [actors[who], role]);
    }
    org = (await db.query("INSERT INTO organizations(name,owner_id) VALUES('I',$1) RETURNING id", [actors.organizer])).rows[0].id;
    const { environment } = await import('../config/environment.js'); environment.databaseUrl = url.toString();
    appPool = (await import('../lib/postgres.js')).pool;
    app = (await import('../app.js')).createApp(); sign = (await import('../lib/jwt.js')).signJwt;
  }, 30000);
  afterAll(async () => {
    app?.locals.stopAbuseProtection?.(); await appPool?.end(); await db?.end();
    if (created) await admin.query(`DROP DATABASE IF EXISTS "${databaseName}"`); await admin.end();
  });

  it('accepts only Creator-uploaded JPEG/PNG/WebP whose bytes match the type, and serves them immutably', async () => {
    expect((await request(app).post('/api/creator/images').set('Content-Type', 'image/png').send(png)).status).toBe(401);
    expect((await upload('ann', 'image/png', png)).status).toBe(403);
    expect((await upload('creator', 'image/png', jpeg)).body).toEqual({ error: 'invalid_image' });
    expect((await upload('creator', 'image/svg+xml', Buffer.from('<svg/>'))).status).toBe(400);
    expect((await upload('creator', 'image/png', Buffer.alloc(0))).status).toBe(400);
    expect((await upload('creator', 'image/jpeg', Buffer.concat([jpeg, Buffer.alloc(2 * 1024 * 1024)]))).body).toEqual({ error: 'image_too_large' });
    const saved = await upload('creator', 'image/jpeg', jpeg).expect(201);
    expect(saved.body).toEqual({ id: expect.any(String), url: `/api/images/${saved.body.id}`, contentType: 'image/jpeg', byteSize: jpeg.length });
    const read = await request(app).get(saved.body.url).buffer(true).parse((res, done) => { const chunks: Buffer[] = []; res.on('data', c => chunks.push(c)); res.on('end', () => done(null, Buffer.concat(chunks))); }).expect(200);
    expect(read.headers['content-type']).toBe('image/jpeg');
    expect(read.headers['cache-control']).toContain('immutable');
    expect(read.headers['x-content-type-options']).toBe('nosniff');
    expect(Buffer.compare(read.body, jpeg)).toBe(0);
    expect((await request(app).get(`/api/images/${randomUUID()}`)).status).toBe(404);
    expect((await request(app).get('/api/images/not-a-uuid')).status).toBe(404);
  });

  it('shows each image only with the clue toward its own checkpoint, through progression and refresh', async () => {
    const image = (await upload('creator', 'image/png', png).expect(201)).body;
    const snapshot = {
      key: 'landmarks', version: 1, displayName: 'Landmarks', theme: 'T', mission: { name: 'M' }, scoring: { model: 'platform' },
      configuration: { normalCheckpointCount: 2, checkpointPositions: [1, 2].map(n => ({ checkpointNumber: n, name: `P${n}`, latitude: 46 + n / 100, longitude: 23, radiusMeters: 25 })),
        finishPoint: { name: 'F', latitude: 46.05, longitude: 23, radiusMeters: 25 } },
      checkpoints: [
        // Checkpoint 1's navigation leads to checkpoint 2, so the landmark image is the destination's.
        { checkpoint: 1, role: 'normal', ...personal('1'), navigationMode: 'landmark', nextLocation: 'Clock Tower', navigationClue: 'Find this clock face.', landmarkImageId: image.id },
        { checkpoint: 2, role: 'normal', ...personal('2'), navigationMode: 'compass', direction: 'W', distance: '110 m', navigationClue: 'Head west.' },
        { role: 'terminal', ...personal('3') },
      ],
    };
    const h = (await db.query(`INSERT INTO hunts (organization_id,created_by_user_id,name,status,template_key,template_version,template_snapshot,hunt_format,access_mode,capacity)
      VALUES($1,$2,'Landmarks','active','landmarks',1,$3,'solo','invitation_only',10) RETURNING id`, [org, actors.organizer, snapshot])).rows[0].id;
    await db.query('INSERT INTO hunt_participants(hunt_id,user_id,joined_at) VALUES($1,$2,clock_timestamp())', [h, actors.ann]);
    const play = async () => (await as('ann', request(app).get(`/api/hunts/${h}/participants/me/play`)).expect(200)).body;
    const arrive = async (s: any) => as('ann', request(app).post(`/api/hunts/${h}/checkpoints/${s.current.checkpointId}/proximity`))
      .send({ latitude: s.current.navigation.target.latitude, longitude: s.current.navigation.target.longitude, accuracyMeters: 3, observedAt: new Date().toISOString() }).expect(200);
    const answer = async (s: any, x: string) => (await as('ann', request(app).post(`/api/hunts/${h}/checkpoints/${s.current.checkpointId}/answer`)).send({ stage: 'personal', answers: { x } }).expect(200)).body;

    let s = await play();
    // Checkpoint 1 is the marked meeting point: no clue and no image.
    expect(s.current).toMatchObject({ ordinal: 1, navigation: { clue: null } });
    await arrive(s); s = await play();
    expect(s.current.navigation.clue).toBeNull();
    s = (await answer(s, '1')).state;
    // Unlocking checkpoint 2 reveals its clue together with its landmark image, but not its marker in history.
    expect(s).toMatchObject({ stage: 'navigate', current: { ordinal: 2 } });
    expect(s.current.navigation.clue).toMatchObject({ navigationMode: 'landmark', nextLocation: 'Clock Tower', navigationClue: 'Find this clock face.', landmarkImageUrl: image.url });
    expect(s.history.map((x: any) => x.ordinal)).toEqual([1]);
    // Refresh/rejoin: the server state is unchanged.
    expect((await play()).current.navigation.clue).toEqual(s.current.navigation.clue);
    await arrive(s); s = await play();
    expect(s).toMatchObject({ stage: 'personal', current: { ordinal: 2 } });
    expect(s.current.navigation.clue.landmarkImageUrl).toBe(image.url);
    s = (await answer(s, '2')).state;
    // The FinishPoint's clue is checkpoint 2's compass route, with no image.
    expect(s.current.navigation.clue).toMatchObject({ navigationMode: 'compass', direction: 'W', navigationClue: 'Head west.', landmarkImageUrl: null });
    expect(JSON.stringify(s)).not.toContain(image.id);
    await arrive(s); s = (await answer(await play(), '3')).state;
    expect(s.stage).toBe('finished');
  });
});
