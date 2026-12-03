import express, { type RequestHandler } from 'express';
import { ParticipantAccessError } from '../domain/participantAccess.js';
import { requireAnyRole, requireAuth, requireRole, type AuthRequest } from '../middleware/auth.js';
import { HuntResults } from '../models/HuntResults.js';
import { Prize, isUuid, prizeActor } from '../models/Prize.js';
import { SpecialAwardType } from '../models/SpecialAwardType.js';

const handle = (handler: RequestHandler): RequestHandler => async (req, res, next) => {
  try { await handler(req, res, next); }
  catch (error) {
    if (error instanceof ParticipantAccessError) { res.status(error.status).json({ error: error.code }); return; }
    next(error);
  }
};
const query = (value: unknown) => typeof value === 'string' && value ? value : undefined;

/**
 * @openapi
 * /api/prizes:
 *   get:
 *     tags: [Prizes]
 *     summary: Prize inventory visible to the caller
 *     description: Admin sees every prize. Organizers see the General pool (not blocked) and Dedicated prizes of, or scoped to, their organizations. With huntId, only prizes that can be configured on that Hunt (active and inside their scope).
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: huntId, schema: { type: string, format: uuid } }
 *       - { in: query, name: pool, schema: { type: string, enum: [general, dedicated] } }
 *       - { in: query, name: status, schema: { type: string, enum: [active, locked, blocked] } }
 *     responses: { 200: { description: Prizes with committed and available units }, 403: { description: Not an Admin or Organizer } }
 *   post:
 *     tags: [Prizes]
 *     summary: Create a prize
 *     description: Admin creates General or Dedicated prizes. Organizers create Dedicated prizes owned by an organization they manage, scoped only to that organization or its Hunts.
 *     security: [{ bearerAuth: [] }]
 *     responses: { 201: { description: Created prize }, 400: { description: Invalid input }, 403: { description: Pool or scope not allowed } }
 * /api/prizes/scope-options:
 *   get:
 *     tags: [Prizes]
 *     summary: Organizations a prize can be scoped to by the caller
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: Organizations } }
 * /api/prizes/{prizeId}:
 *   patch:
 *     tags: [Prizes]
 *     summary: Edit a prize (Admin, or the owning organization's Organizer)
 *     description: Stock cannot go below committed units; scope can change only while the prize is unused.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: prizeId, required: true, schema: { type: string, format: uuid } }]
 *     responses: { 200: { description: Updated prize }, 409: { description: quantity_below_committed, prize_in_use or prize_blocked } }
 * /api/prizes/{prizeId}/status:
 *   post:
 *     tags: [Prizes]
 *     summary: Lock, unlock, block or unblock a prize
 *     description: lock/unlock stops or resumes new Hunt configurations (owner or Admin). block/unblock is Admin only and needs a reason; a blocked prize stops Hunts from publishing and is withheld at close.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: prizeId, required: true, schema: { type: string, format: uuid } }]
 *     requestBody: { required: true, content: { application/json: { schema: { type: object, required: [action], properties: { action: { type: string, enum: [lock, unlock, block, unblock] }, reason: { type: string, maxLength: 500 } } } } } }
 *     responses: { 200: { description: Updated prize }, 403: { description: Not allowed }, 409: { description: invalid_prize_state } }
 */
const prizes = express.Router();
prizes.use(requireAuth, requireAnyRole(['admin', 'organizer']));
prizes.get('/', handle(async (req: AuthRequest, res) => {
  const huntId = query(req.query.huntId);
  if (huntId && !isUuid(huntId)) { res.status(404).json({ error: 'not_found' }); return; }
  res.json(await Prize.list(prizeActor(req.user!), { huntId, pool: query(req.query.pool), status: query(req.query.status) }));
}));
prizes.get('/scope-options', handle(async (req: AuthRequest, res) => { res.json(await Prize.scopeOptions(prizeActor(req.user!))); }));
prizes.post('/', handle(async (req: AuthRequest, res) => { res.status(201).json(await Prize.create(prizeActor(req.user!), req.body ?? {})); }));
prizes.patch('/:prizeId', handle(async (req: AuthRequest, res) => {
  if (!isUuid(req.params.prizeId)) { res.status(404).json({ error: 'not_found' }); return; }
  res.json(await Prize.update(prizeActor(req.user!), String(req.params.prizeId), req.body ?? {}));
}));
prizes.post('/:prizeId/status', handle(async (req: AuthRequest, res) => {
  if (!isUuid(req.params.prizeId)) { res.status(404).json({ error: 'not_found' }); return; }
  res.json(await Prize.setStatus(prizeActor(req.user!), String(req.params.prizeId), req.body?.action, req.body?.reason));
}));
export const prizesRouter = prizes;

/**
 * @openapi
 * /api/admin/special-award-types:
 *   get:
 *     tags: [Prizes]
 *     summary: Admin list of predefined Special Award types (active and retired)
 *     security: [{ bearerAuth: [] }]
 *     responses: { 200: { description: Special Award types } }
 *   post:
 *     tags: [Prizes]
 *     summary: Admin defines a Special Award type with a computable metric (team_accuracy or personal_accuracy)
 *     security: [{ bearerAuth: [] }]
 *     responses: { 201: { description: Created type }, 409: { description: award_type_exists } }
 * /api/admin/special-award-types/{key}:
 *   patch:
 *     tags: [Prizes]
 *     summary: Admin edits or retires a Special Award type
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: key, required: true, schema: { type: string } }]
 *     responses: { 200: { description: Updated type }, 409: { description: award_type_needs_metric } }
 * /api/admin/prize-awards:
 *   get:
 *     tags: [Prizes]
 *     summary: Admin view of prize allocations and winners across Hunts
 *     security: [{ bearerAuth: [] }]
 *     parameters:
 *       - { in: query, name: huntId, schema: { type: string, format: uuid } }
 *       - { in: query, name: claimStatus, schema: { type: string, enum: [pending, ready, handed_over, delivered, cancelled] } }
 *     responses: { 200: { description: Awards newest first } }
 */
const admin = express.Router();
// Guards are per route: this router is mounted on /api/admin next to other Admin routers.
const adminOnly = [requireAuth, requireRole('admin')];
admin.get('/special-award-types', ...adminOnly, handle(async (_req, res) => { res.json(await SpecialAwardType.list(false)); }));
admin.post('/special-award-types', ...adminOnly, handle(async (req, res) => { res.status(201).json(await SpecialAwardType.create(req.body)); }));
admin.patch('/special-award-types/:key', ...adminOnly, handle(async (req, res) => { res.json(await SpecialAwardType.update(String(req.params.key), req.body)); }));
admin.get('/prize-awards', ...adminOnly, handle(async (req, res) => {
  const huntId = query(req.query.huntId);
  if (huntId && !isUuid(huntId)) { res.json([]); return; }
  res.json(await HuntResults.adminAwards({ huntId, claimStatus: query(req.query.claimStatus) }));
}));
export const adminPrizesRouter = admin;

/**
 * @openapi
 * /api/hunts/{id}/results:
 *   get:
 *     tags: [Participant gameplay]
 *     summary: Locked final results, prize winners and the shared ceremony timeline
 *     description: For the Hunt's participants, staff and Admin. Closes the Hunt first when its scheduled end passed or every participant finished. Before close, ready is false and closesAt drives the countdown. ceremonyStartsAt and the step offsets are saved with the results, so every viewer and every refresh sees the same reveal. Participants see awarded prizes and, for their own awards, the collection instructions; staff also see unfilled or withheld awards and claim status.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses: { 200: { description: Results or the close countdown }, 404: { description: Not a member, staff or Admin } }
 * /api/hunts/{id}/results/awards/{awardId}:
 *   patch:
 *     tags: [Hunts]
 *     summary: Organizer or Admin updates a won prize's claim/delivery status
 *     security: [{ bearerAuth: [] }]
 *     requestBody: { required: true, content: { application/json: { schema: { type: object, required: [claimStatus], properties: { claimStatus: { type: string, enum: [pending, ready, handed_over, delivered, cancelled] } } } } } }
 *     responses: { 200: { description: Updated claim status }, 403: { description: Not the Organizer or Admin } }
 */
const results = express.Router({ mergeParams: true });
results.use(requireAuth, (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  return isUuid(req.params.id) ? next() : res.status(404).json({ error: 'not_found' });
});
results.get('/', handle(async (req: AuthRequest, res) => { res.json(await HuntResults.view(String(req.params.id), req.user!)); }));
results.patch('/awards/:awardId', handle(async (req: AuthRequest, res) => {
  if (!isUuid(req.params.awardId)) { res.status(404).json({ error: 'not_found' }); return; }
  res.json(await HuntResults.setClaimStatus(String(req.params.id), String(req.params.awardId), req.body?.claimStatus, req.user!));
}));
export const huntResultsRouter = results;
