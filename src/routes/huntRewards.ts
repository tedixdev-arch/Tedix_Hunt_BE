import express, { type Response } from 'express';
import type { PoolClient } from 'pg';
import { isRewardKind, isRewardProvider, isVirtualRewardCategory } from '../domain/rewards.js';
import { huntPlaceSql, isDistribution, isLogisticsMethod, prizeFitsHunt, reservedUnits, usedUnitsSql } from '../domain/prizes.js';
import { ParticipantAccessError, fail } from '../domain/participantAccess.js';
import { pool } from '../lib/postgres.js';
import { requireAuth, type AuthRequest } from '../middleware/auth.js';
import { Hunt, type IHunt } from '../models/Hunt.js';
import { HuntReward, type RewardDetails } from '../models/HuntReward.js';
import { HuntRoles } from '../models/HuntRole.js';
import { inTransaction, isUuid } from '../models/Prize.js';
import { SpecialAwardType } from '../models/SpecialAwardType.js';

const router = express.Router({ mergeParams: true });
const commonFields = new Set(['provider', 'kind', 'category', 'name', 'description', 'quantity', 'prizeId', 'distribution',
  'logisticsMethod', 'logisticsInstructions']);
const isUniqueViolation = (error: unknown) => (error as { code?: string })?.code === '23505';

const authorize = async (req: AuthRequest, res: Response, write: boolean) => {
  const huntId = String(req.params.id);
  const hunt = await Hunt.findById(huntId);
  if (!hunt) {
    res.status(404).json({ error: 'not_found' });
    return null;
  }
  // Admin and the Hunt's Organizers configure prizes independently; supervisors may read them.
  const admin = !req.user!.isGuest && req.user!.roles.includes('admin');
  const organizer = admin || await HuntRoles.hasRole(huntId, req.user!.id, 'organizer');
  const supervisor = write ? false : await HuntRoles.hasRole(huntId, req.user!.id, 'supervisor');
  if (!organizer && !supervisor) {
    res.status(403).json({ error: 'forbidden' });
    return null;
  }
  if (write && hunt.status !== 'draft') {
    res.status(409).json({ error: 'invalid_hunt_state' });
    return null;
  }
  // Independent Organizer workspaces cannot configure rewards.
  if (write && hunt.organizationIndependent === true) {
    res.status(403).json({ error: 'rewards_unavailable_independent' });
    return null;
  }
  return hunt;
};

const parseDetails = (values: Record<string, unknown>, hunt?: IHunt): RewardDetails | null => {
  if (!isRewardProvider(values.provider) || !isRewardKind(values.kind)
      || !Number.isInteger(values.quantity) || (values.quantity as number) < 1 || (values.quantity as number) > 1000) return null;

  const name = values.name == null ? null : typeof values.name === 'string' ? values.name.trim() : undefined;
  const description = values.description == null
    ? null : typeof values.description === 'string' ? values.description.trim() || null : undefined;
  if (name === undefined || description === undefined) return null;
  // Shared or per-member only matters for Teams; Single Hunters always receive the prize themselves.
  const distribution = values.distribution == null ? 'shared' : values.distribution;
  if (!isDistribution(distribution)) return null;
  const logisticsMethod = values.logisticsMethod ?? null;
  if (logisticsMethod !== null && !isLogisticsMethod(logisticsMethod)) return null;
  const instructions = values.logisticsInstructions == null ? null
    : typeof values.logisticsInstructions === 'string' ? values.logisticsInstructions.trim().slice(0, 1000) || null : undefined;
  if (instructions === undefined || (logisticsMethod === 'custom' && !instructions)) return null;
  const common = { quantity: values.quantity as number, distribution: hunt?.format === 'team' ? distribution : 'shared' as const,
    logisticsMethod, logisticsInstructions: instructions };

  if (values.provider === 'inventory') {
    if (!isUuid(values.prizeId)) return null;
    // Name, description and kind are copied from the inventory prize when the row is saved.
    return { provider: 'inventory', kind: values.kind, category: null, name: name || 'Prize', description, prizeId: values.prizeId, ...common };
  }
  if (values.prizeId != null) return null;
  if (values.provider === 'organizer') {
    if (!name) return null;
    if (values.category != null && !isVirtualRewardCategory(values.category)) return null;
    return {
      provider: values.provider, kind: values.kind,
      category: values.category ?? null, name, description, prizeId: null, ...common,
    };
  }
  if (values.kind === 'virtual') {
    if (!isVirtualRewardCategory(values.category)) return null;
    return {
      provider: values.provider, kind: values.kind, category: values.category,
      name: null, description: null, prizeId: null, ...common,
    };
  }
  return {
    provider: values.provider, kind: values.kind, category: null,
    name: null, description: null, prizeId: null, ...common,
  };
};

async function huntPlace(client: Pick<PoolClient, 'query'>, huntId: string) {
  const row = (await client.query(`SELECT ${huntPlaceSql()} FROM hunts h WHERE h.id=$1`, [huntId])).rows[0];
  return { id: row.id, organizationId: row.organization_id, country: row.country, region: row.region, city: row.city };
}

/**
 * Saves a reward row. An inventory prize is checked under its row lock: it must be active and inside its scope for this
 * Hunt, and the units this row reserves must fit the stock left after every other Hunt's reservations and awards.
 */
async function saveWithPrize<T>(hunt: IHunt, details: RewardDetails, rowId: string | null, winners: number,
  write: (db: Pick<PoolClient, 'query'>) => Promise<T>): Promise<T> {
  if (details.provider !== 'inventory') return write(pool);
  return inTransaction(async client => {
    const prize = (await client.query('SELECT * FROM prizes WHERE id=$1 FOR UPDATE', [details.prizeId])).rows[0];
    if (!prize) fail(400, 'invalid_prize');
    const fits = prizeFitsHunt({ pool: prize.pool, status: prize.status, scopeCountry: prize.scope_country, scopeRegion: prize.scope_region,
      scopeCity: prize.scope_city, scopeOrganizationId: prize.scope_organization_id, scopeHuntId: prize.scope_hunt_id,
      ownerOrganizationId: prize.owner_organization_id },
    await huntPlace(client, hunt.id));
    if (!fits) fail(409, 'prize_not_available');
    const used = (await client.query(usedUnitsSql, [prize.id, rowId])).rows[0].used as number;
    if (used + reservedUnits({ ...details, winners }, { format: hunt.format, teamSize: hunt.teamSize }) > prize.quantity_total) {
      fail(409, 'prize_quantity_insufficient');
    }
    Object.assign(details, { name: prize.name, description: prize.description, kind: prize.kind, category: null });
    return write(client);
  });
}

const specialLimits = (values: Record<string, unknown>) => {
  const winners = values.winners ?? 1;
  const top = values.eligibleTopPercent ?? null;
  if (!Number.isInteger(winners) || (winners as number) < 1 || (winners as number) > 10) return null;
  if (top !== null && (!Number.isInteger(top) || (top as number) < 1 || (top as number) > 100)) return null;
  return { winners: winners as number, top: top as number | null };
};

/** Prize errors raised inside a save become their status code; anything else is an unexpected error. */
const prizeError = (res: Response, error: unknown) => {
  if (error instanceof ParticipantAccessError) { res.status(error.status).json({ error: error.code }); return true; }
  if (isUniqueViolation(error)) { res.status(409).json({ error: 'reward_conflict' }); return true; }
  return false;
};

const parseObject = (body: unknown, allowed: Set<string>): Record<string, unknown> | null => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const values = body as Record<string, unknown>;
  if (Object.keys(values).some((key) => !allowed.has(key))) return null;
  return values;
};

/**
 * @openapi
 * /api/hunts/{id}/rewards:
 *   get:
 *     tags: [Rewards]
 *     summary: Read a Hunt's persisted reward configuration
 *     description: Hunt-specific organizers and supervisors may read rewards. Special-award definition metadata is not duplicated in this response.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { description: Leaderboard and special award records, content: { application/json: { schema: { $ref: '#/components/schemas/HuntRewards' } } } }
 *       401: { $ref: '#/components/responses/HuntUnauthorized' }
 *       403: { $ref: '#/components/responses/HuntForbidden' }
 *       404: { $ref: '#/components/responses/HuntNotFound' }
 */
router.get('/', requireAuth, async (req: AuthRequest, res) => {
  if (!await authorize(req, res, false)) return;
  return res.json(await HuntReward.list(String(req.params.id)));
});

const leaderboardFields = new Set([...commonFields, 'place']);

/**
 * @openapi
 * /api/hunts/{id}/rewards/leaderboard:
 *   post:
 *     tags: [Rewards]
 *     summary: Add one reward allocation for a leaderboard place
 *     description: Hunt organizer only; the Hunt must be a draft. A place can have one allocation.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     requestBody: { required: true, content: { application/json: { schema: { $ref: '#/components/schemas/LeaderboardRewardInput' } } } }
 *     responses:
 *       201: { description: Created reward, content: { application/json: { schema: { $ref: '#/components/schemas/LeaderboardReward' } } } }
 *       400: { description: Invalid reward configuration }
 *       409: { description: Hunt is not a draft or the place is already configured }
 */
router.post('/leaderboard', requireAuth, async (req: AuthRequest, res) => {
  const hunt = await authorize(req, res, true);
  if (!hunt) return;
  const values = parseObject(req.body, leaderboardFields);
  const details = values && parseDetails(values, hunt);
  if (!values || !details || !Number.isInteger(values.place)
      || (values.place as number) < 1 || (values.place as number) > 50) {
    return res.status(400).json({ error: 'invalid_input' });
  }
  try {
    const reward = await saveWithPrize(hunt, details, null, 1,
      db => HuntReward.createLeaderboard(hunt.id, values.place as number, details, db));
    if (!reward) return res.status(409).json({ error: 'invalid_hunt_state' });
    return res.status(201).json(reward);
  } catch (error) {
    if (prizeError(res, error)) return;
    throw error;
  }
});

/**
 * @openapi
 * /api/hunts/{id}/rewards/leaderboard/{rewardId}:
 *   patch:
 *     tags: [Rewards]
 *     summary: Update a draft Hunt leaderboard reward
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *       - { in: path, name: rewardId, required: true, schema: { type: string, format: uuid } }
 *     requestBody: { required: true, content: { application/json: { schema: { $ref: '#/components/schemas/LeaderboardRewardInput' } } } }
 *     responses: { 200: { description: Updated reward }, 400: { description: Invalid input }, 404: { description: Reward not found }, 409: { description: Invalid Hunt state or place conflict } }
 *   delete:
 *     tags: [Rewards]
 *     summary: Delete a draft Hunt leaderboard reward
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *       - { in: path, name: rewardId, required: true, schema: { type: string, format: uuid } }
 *     responses: { 204: { description: Reward deleted }, 404: { description: Reward not found }, 409: { description: Invalid Hunt state } }
 */
router.patch('/leaderboard/:rewardId', requireAuth, async (req: AuthRequest, res) => {
  const hunt = await authorize(req, res, true);
  if (!hunt) return;
  const values = parseObject(req.body, leaderboardFields);
  if (!values || Object.keys(values).length === 0) return res.status(400).json({ error: 'invalid_input' });
  const existing = await HuntReward.findLeaderboard(String(req.params.id), String(req.params.rewardId));
  if (!existing) return res.status(404).json({ error: 'not_found' });
  const merged = { ...existing, ...values };
  const details = parseDetails(merged, hunt);
  if (!details || !Number.isInteger(merged.place) || merged.place < 1 || merged.place > 50) {
    return res.status(400).json({ error: 'invalid_input' });
  }
  try {
    const reward = await saveWithPrize(hunt, details, existing.id, 1,
      db => HuntReward.updateLeaderboard(existing.huntId, existing.id, merged.place, details, db));
    if (!reward) return res.status(409).json({ error: 'invalid_hunt_state' });
    return res.json(reward);
  } catch (error) {
    if (prizeError(res, error)) return;
    throw error;
  }
});

router.delete('/leaderboard/:rewardId', requireAuth, async (req: AuthRequest, res) => {
  if (!await authorize(req, res, true)) return;
  const existing = await HuntReward.findLeaderboard(String(req.params.id), String(req.params.rewardId));
  if (!existing) return res.status(404).json({ error: 'not_found' });
  if (!await HuntReward.deleteLeaderboard(existing.huntId, existing.id)) {
    return res.status(409).json({ error: 'invalid_hunt_state' });
  }
  return res.status(204).send();
});

const specialFields = new Set([...commonFields, 'definitionKey', 'winners', 'eligibleTopPercent']);

/**
 * @openapi
 * /api/hunts/{id}/rewards/special:
 *   post:
 *     tags: [Rewards]
 *     summary: Configure a predefined Special Award on a draft Hunt
 *     description: Hunt organizer only. The definition key must come from reward options and can be configured once per Hunt.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     requestBody: { required: true, content: { application/json: { schema: { $ref: '#/components/schemas/SpecialAwardInput' } } } }
 *     responses: { 201: { description: Created award }, 400: { description: Invalid configuration }, 409: { description: Invalid Hunt state or definition conflict } }
 */
router.post('/special', requireAuth, async (req: AuthRequest, res) => {
  const hunt = await authorize(req, res, true);
  if (!hunt) return;
  const values = parseObject(req.body, specialFields);
  const details = values && parseDetails(values, hunt);
  const limits = values && specialLimits(values);
  if (!values || !details || !limits || !await SpecialAwardType.isActive(values.definitionKey)) {
    return res.status(400).json({ error: 'invalid_input' });
  }
  try {
    const reward = await saveWithPrize(hunt, details, null, limits.winners,
      db => HuntReward.createSpecial(hunt.id, values.definitionKey as string, limits.winners, limits.top, details, db));
    if (!reward) return res.status(409).json({ error: 'invalid_hunt_state' });
    return res.status(201).json(reward);
  } catch (error) {
    if (prizeError(res, error)) return;
    throw error;
  }
});

/**
 * @openapi
 * /api/hunts/{id}/rewards/special/{rewardId}:
 *   patch:
 *     tags: [Rewards]
 *     summary: Update a predefined Special Award reward on a draft Hunt
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *       - { in: path, name: rewardId, required: true, schema: { type: string, format: uuid } }
 *     requestBody: { required: true, content: { application/json: { schema: { $ref: '#/components/schemas/SpecialAwardInput' } } } }
 *     responses: { 200: { description: Updated award }, 400: { description: Invalid configuration }, 404: { description: Award not found }, 409: { description: Invalid Hunt state or definition conflict } }
 *   delete:
 *     tags: [Rewards]
 *     summary: Delete a Special Award configuration from a draft Hunt
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: path, name: id, required: true, schema: { type: string, format: uuid } }
 *       - { in: path, name: rewardId, required: true, schema: { type: string, format: uuid } }
 *     responses: { 204: { description: Award deleted }, 404: { description: Award not found }, 409: { description: Invalid Hunt state } }
 */
router.patch('/special/:rewardId', requireAuth, async (req: AuthRequest, res) => {
  const hunt = await authorize(req, res, true);
  if (!hunt) return;
  const values = parseObject(req.body, specialFields);
  if (!values || Object.keys(values).length === 0) return res.status(400).json({ error: 'invalid_input' });
  const existing = await HuntReward.findSpecial(String(req.params.id), String(req.params.rewardId));
  if (!existing) return res.status(404).json({ error: 'not_found' });
  const merged = { ...existing, ...values };
  const details = parseDetails(merged, hunt);
  const limits = specialLimits(merged);
  if (!details || !limits || !await SpecialAwardType.isActive(merged.definitionKey)) {
    return res.status(400).json({ error: 'invalid_input' });
  }
  try {
    const reward = await saveWithPrize(hunt, details, existing.id, limits.winners,
      db => HuntReward.updateSpecial(existing.huntId, existing.id, merged.definitionKey, limits.winners, limits.top, details, db));
    if (!reward) return res.status(409).json({ error: 'invalid_hunt_state' });
    return res.json(reward);
  } catch (error) {
    if (prizeError(res, error)) return;
    throw error;
  }
});

router.delete('/special/:rewardId', requireAuth, async (req: AuthRequest, res) => {
  if (!await authorize(req, res, true)) return;
  const existing = await HuntReward.findSpecial(String(req.params.id), String(req.params.rewardId));
  if (!existing) return res.status(404).json({ error: 'not_found' });
  if (!await HuntReward.deleteSpecial(existing.huntId, existing.id)) {
    return res.status(409).json({ error: 'invalid_hunt_state' });
  }
  return res.status(204).send();
});

export const huntRewardsRouter = router;
