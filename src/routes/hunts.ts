import { configureHuntRadii } from '../models/HuntCheckpointRadius.js';
import { LocalSelectionError } from '../models/OrganizerLocalTemplate.js';
import { validRadiusPatch } from '../domain/checkpointRadius.js';
import { projectHuntForReader } from '../domain/customExercises.js';
import express from 'express';
import { requireAnyRole, requireAuth, type AuthRequest } from '../middleware/auth.js';
import { Hunt, type UpdateHuntGeneralSetupInput } from '../models/Hunt.js';
import { pool } from '../lib/postgres.js';
import { HuntReward } from '../models/HuntReward.js';
import { HuntResults } from '../models/HuntResults.js';
import { HuntRoles } from '../models/HuntRole.js';
import { Organization } from '../models/Organization.js';
import { HuntTemplates } from '../models/HuntTemplate.js';
import { validTeamSize, supportedHuntOptionValues } from '../domain/huntOptions.js';
import { validateHuntForPublish } from '../domain/huntReadiness.js';
import { isLifecycleAction, lifecycleActions } from '../domain/huntLifecycle.js';
import { participationForSelection, participationViolation } from '../domain/templateParticipation.js';

const router = express.Router();


const updateFields = new Set([
  'name', 'country', 'region', 'city', 'startDate', 'startTime', 'timezone',
  'durationMinutes', 'capacity', 'contactName',
  'templateKey',
  'format', 'teamSize', 'accessMode', 'difficulty', 'checkpointOrder',
]);

const validDate = (value: string): boolean => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime())
    && date.getUTCFullYear() === Number(match[1])
    && date.getUTCMonth() + 1 === Number(match[2])
    && date.getUTCDate() === Number(match[3]);
};

const validTimezone = (value: string): boolean => {
  if (/^[+-]\d{2}:\d{2}$/.test(value)) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
};

const parseDraftUpdate = (body: unknown): UpdateHuntGeneralSetupInput | null => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const values = body as Record<string, unknown>;
  const keys = Object.keys(values);
  if (keys.length === 0 || keys.some((key) => !updateFields.has(key))) return null;

  const update: UpdateHuntGeneralSetupInput = {};
  for (const key of keys) {
    const value = values[key];
    if (['name', 'country', 'region', 'city', 'contactName'].includes(key)) {
      if (typeof value !== 'string' || !value.trim()) return null;
      (update as Record<string, unknown>)[key] = value.trim();
    } else if (key === 'startDate') {
      if (typeof value !== 'string' || !validDate(value)) return null;
      update.startDate = value;
    } else if (key === 'startTime') {
      if (typeof value !== 'string' || !/^(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?$/.test(value)) return null;
      update.startTime = value.length === 5 ? `${value}:00` : value;
    } else if (key === 'timezone') {
      if (typeof value !== 'string' || !value.trim() || !validTimezone(value.trim())) return null;
      update.timezone = value.trim();
    } else if (key === 'durationMinutes' || key === 'capacity') {
      if (!Number.isInteger(value) || (value as number) < 1) return null;
      update[key] = value as number;
    } else if (key === 'templateKey') {
      if (typeof value !== 'string' || !value.trim()) return null;
      update.templateKey = value.trim();
    } else if (key === 'format') {
      if (value !== 'solo' && value !== 'team') return null;
      update.format = value;
    } else if (key === 'teamSize') {
      if (value !== null && !validTeamSize(value)) return null;
      update.teamSize = value as number | null;
    } else if (key in supportedHuntOptionValues) {
      // Prototype choices are rejected until the pilot runtime actually supports them.
      if (value !== supportedHuntOptionValues[key as keyof typeof supportedHuntOptionValues]) return null;
      (update as Record<string, unknown>)[key] = value;
    }
  }
  if (update.format === 'solo') {
    if (update.teamSize != null) return null;
    update.teamSize = null;
  }
  return update;
};

/**
 * @openapi
 * tags:
 *   - name: Hunts
 *     description: Hunt drafts and lifecycle
 * components:
 *   schemas:
 *     HuntReadinessIssue:
 *       type: object
 *       required: [section, field, message]
 *       properties:
 *         section: { type: string, enum: [general, template, options] }
 *         field: { type: string }
 *         message: { type: string }
 *     HuntNotReadyError:
 *       type: object
 *       required: [error, issues]
 *       properties:
 *         error: { type: string, enum: [hunt_not_ready] }
 *         issues: { type: array, items: { $ref: '#/components/schemas/HuntReadinessIssue' } }
 *   responses:
 *     HuntUnauthorized: { description: Authentication required, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *     HuntForbidden: { description: Hunt access denied, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *     HuntNotFound: { description: Hunt or organization not found, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *     InvalidHuntState: { description: Invalid Hunt state transition, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */

/**
 * @openapi
 * /api/hunts:
 *   get:
 *     tags: [Hunts]
 *     summary: List manageable Hunts
 *     description: Returns only Hunts where the authenticated user is a Hunt-specific organizer or supervisor.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200:
 *         description: Accessible Hunts, ordered by most recently updated and then created
 *         content:
 *           application/json:
 *             schema:
 *               type: array
 *               items: { $ref: '#/components/schemas/HuntListItem' }
 *       401: { $ref: '#/components/responses/HuntUnauthorized' }
 *   post:
 *     tags: [Hunts]
 *     summary: Create a Hunt draft
 *     description: Requires creator or organizer capability and organization membership.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [organizationId, name]
 *             properties:
 *               organizationId: { type: string, format: uuid }
 *               name: { type: string }
 *     responses:
 *       201: { description: Hunt draft created, content: { application/json: { schema: { $ref: '#/components/schemas/Hunt' } } } }
 *       400: { description: Invalid input, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       401: { $ref: '#/components/responses/HuntUnauthorized' }
 *       403: { $ref: '#/components/responses/HuntForbidden' }
 *       404: { $ref: '#/components/responses/HuntNotFound' }
 */
router.get('/', requireAuth, async (req: AuthRequest, res) => {
  const hunts = await Hunt.findForUser(req.user!.id);
  return res.json(hunts.map(hunt => projectHuntForReader(hunt, hunt.huntRoles.includes('organizer'))));
});

router.post('/', requireAuth, requireAnyRole(['creator', 'organizer']), async (req: AuthRequest, res) => {
  const organizationId = typeof req.body.organizationId === 'string' ? req.body.organizationId : '';
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  if (!organizationId || !name) return res.status(400).json({ error: 'invalid_input' });

  const organization = await Organization.findById(organizationId);
  if (!organization) return res.status(404).json({ error: 'not_found' });
  const userId = req.user!.id;
  const [isOwner, isMember] = await Promise.all([
    Organization.isOwner(userId, organizationId),
    Organization.isMember(userId, organizationId),
  ]);
  if (!isOwner && !isMember) return res.status(403).json({ error: 'forbidden' });

  const hunt = await Hunt.createWithOrganizerRole({ organizationId, createdByUserId: userId, name });
  return res.status(201).json(hunt);
});

/**
 * @openapi
 * /api/hunts/{id}:
 *   get:
 *     tags: [Hunts]
 *     summary: Read a Hunt
 *     description: Hunt organizers and supervisors may read the Hunt. A custom exercise snapshot is returned only to Hunt organizers; supervisor-only readers receive templateSnapshot=null until controlled gameplay delivery exists.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { description: Hunt, content: { application/json: { schema: { $ref: '#/components/schemas/Hunt' } } } }
 *       401: { $ref: '#/components/responses/HuntUnauthorized' }
 *       403: { $ref: '#/components/responses/HuntForbidden' }
 *       404: { $ref: '#/components/responses/HuntNotFound' }
 *   patch:
 *     tags: [Hunts]
 *     summary: Partially update a draft Hunt
 *     description: Only a Hunt-specific organizer may update General Setup, select an approved template, or save supported pilot options, and only while the Hunt is a draft. Unsupported prototype options are rejected. Template version and snapshot are generated by the backend.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             minProperties: 1
 *             properties:
 *               name: { type: string }
 *               country: { type: string }
 *               region: { type: string }
 *               city: { type: string }
 *               startDate: { type: string, format: date }
 *               startTime: { type: string, description: Local time in HH:MM or HH:MM:SS format }
 *               timezone: { type: string, example: Europe/Bucharest, description: IANA timezone }
 *               durationMinutes: { type: integer, minimum: 1 }
 *               capacity: { type: integer, minimum: 1 }
 *               contactName: { type: string }
 *               templateKey: { type: string, example: signal-cluj-napoca }
 *               format: { type: string, enum: [solo, team], description: Saved participation mode; readiness remains capability gated }
 *               teamSize: { type: integer, nullable: true, minimum: 1, maximum: 2147483647, description: Configuration only; null for Solo. Variable-size live readiness requires D2/D5 approval }
 *               accessMode: { type: string, enum: [invitation_only], description: Currently supported pilot value; does not generate invitations }
 *               difficulty: { type: string, enum: [easy], description: Currently supported pilot value }
 *               checkpointOrder: { type: string, enum: [recommended], description: Currently supported pilot value }
 *             additionalProperties: false
 *     responses:
 *       200: { description: Updated Hunt, content: { application/json: { schema: { $ref: '#/components/schemas/Hunt' } } } }
 *       400: { description: Invalid input, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 *       401: { $ref: '#/components/responses/HuntUnauthorized' }
 *       403: { $ref: '#/components/responses/HuntForbidden' }
 *       404: { $ref: '#/components/responses/HuntNotFound' }
 *       409: { $ref: '#/components/responses/InvalidHuntState' }
 */
router.get('/:id', requireAuth, async (req: AuthRequest, res) => {
  const id = String(req.params.id);
  const hunt = await Hunt.findById(id);
  if (!hunt) return res.status(404).json({ error: 'not_found' });
  const userId = req.user!.id;
  const [organizer, supervisor] = await Promise.all([
    HuntRoles.hasRole(id, userId, 'organizer'),
    HuntRoles.hasRole(id, userId, 'supervisor'),
  ]);
  if (!organizer && !supervisor) return res.status(403).json({ error: 'forbidden' });
  return res.json(projectHuntForReader(hunt, organizer));
});

router.patch('/:id', requireAuth, async (req: AuthRequest, res) => {
  const id = String(req.params.id);
  const hunt = await Hunt.findById(id);
  if (!hunt) return res.status(404).json({ error: 'not_found' });
  if (!(await HuntRoles.hasRole(id, req.user!.id, 'organizer'))) {
    return res.status(403).json({ error: 'forbidden' });
  }
  const update = parseDraftUpdate(req.body);
  if (!update) return res.status(400).json({ error: 'invalid_input' });
  if (hunt.status !== 'draft') return res.status(409).json({ error: 'invalid_hunt_state' });
  if ((update.format ?? hunt.format) === 'solo' && update.teamSize != null) {
    return res.status(400).json({ error: 'invalid_input' });
  }
  if (update.templateKey && hunt.templateId) return res.status(409).json({ error: 'template_selection_conflict' });
  if (update.templateKey) {
    // Only an approved identity may be instantiated. Keep the version and its complete content
    // together from this single resolution so the Hunt records exactly what was selected.
    const template = await HuntTemplates.findApprovedByKeyWithLatestVersion(update.templateKey);
    if (!template) return res.status(400).json({ error: 'invalid_input' });
    update.templateKey = template.key;
    update.templateVersion = template.version;
    update.templateSnapshot = template.content as Record<string, unknown>;
    // The Template fixes the Hunt format; team size follows its range (null for Single Hunters).
    const current = { format: update.format ?? hunt.format, teamSize: update.teamSize !== undefined ? update.teamSize : hunt.teamSize };
    const participation = participationForSelection(update.templateSnapshot, current);
    if (participation.format && participation.format !== current.format) update.format = participation.format;
    if (participation.teamSize !== current.teamSize) update.teamSize = participation.teamSize;
  }
  // Format, capacity and team size must respect the selected Template's participation rules.
  const snapshot = update.templateSnapshot ?? hunt.templateSnapshot;
  if (snapshot) {
    const violation = participationViolation(snapshot, { format: update.format, capacity: update.capacity, teamSize: update.teamSize });
    if (violation) return res.status(400).json(violation);
  }
  const updated = await Hunt.updateDraft(id, update);
  if (!updated) {
    const current = await Hunt.findById(id);
    return res.status(409).json({ error: update.templateKey && current?.templateId ? 'template_selection_conflict' : 'invalid_hunt_state' });
  }
  return res.json(updated);
});

/**
 * @openapi
 * /api/hunts/{id}/access:
 *   post:
 *     tags: [Hunts]
 *     summary: Create or retrieve stable participant access
 *     description: Requires the Hunt-specific organizer role. Creates access only for published, active, or paused Hunts; repeated requests return the same code. Supervisors cannot generate access.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { description: Stable Hunt access code (no frontend URL), content: { application/json: { schema: { $ref: '#/components/schemas/HuntAccess' } } } }
 *       401: { $ref: '#/components/responses/HuntUnauthorized' }
 *       403: { $ref: '#/components/responses/HuntForbidden' }
 *       404: { $ref: '#/components/responses/HuntNotFound' }
 *       409: { $ref: '#/components/responses/InvalidHuntState' }
 */
router.post('/:id/access', requireAuth, async (req: AuthRequest, res) => {
  res.set('Cache-Control', 'no-store');
  const id = String(req.params.id);
  const hunt = await Hunt.findById(id);
  if (!hunt) return res.status(404).json({ error: 'not_found' });
  if (!(await HuntRoles.hasRole(id, req.user!.id, 'organizer'))) {
    return res.status(403).json({ error: 'forbidden' });
  }
  if (!['published', 'active', 'paused'].includes(hunt.status)) {
    return res.status(409).json({ error: 'invalid_hunt_state' });
  }
  const accessedHunt = await Hunt.ensureAccessCode(id);
  if (!accessedHunt?.accessCode) return res.status(409).json({ error: 'invalid_hunt_state' });
  return res.json({ huntId: accessedHunt.id, code: accessedHunt.accessCode, enabled: accessedHunt.invitationEnabled ?? true });
});

/**
 * @openapi
 * /api/hunts/{id}/access:
 *   delete:
 *     tags: [Hunts]
 *     summary: Disable invitation admission while preserving memberships
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { description: Invitation disabled }
 *       401: { description: Authentication required }
 *       403: { description: Hunt Organizer required }
 *       404: { description: Hunt not found }
 *       409: { description: Invalid Hunt state }
 * /api/hunts/{id}/access/regenerate:
 *   post:
 *     tags: [Hunts]
 *     summary: Replace and enable invitation; invalidate previous code
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { description: New code and enabled status }
 *       401: { description: Authentication required }
 *       403: { description: Hunt Organizer required }
 *       404: { description: Hunt not found }
 *       409: { description: Invalid Hunt state }
 */
for (const regenerate of [false, true]) {
  router[regenerate ? 'post' : 'delete'](regenerate ? '/:id/access/regenerate' : '/:id/access', requireAuth, async (req: AuthRequest, res) => {
    const id = String(req.params.id);
    if (!await Hunt.findById(id)) return res.status(404).json({ error: 'not_found' });
    if (!await HuntRoles.hasRole(id, req.user!.id, 'organizer')) return res.status(403).json({ error: 'forbidden' });
    const hunt = await Hunt.setInvitation(id, regenerate);
    if (!hunt) return res.status(409).json({ error: 'invalid_hunt_state' });
    res.set('Cache-Control', 'no-store');
    return res.json({ huntId: id, code: hunt.accessCode, enabled: hunt.invitationEnabled });
  });
}

/**
 * @openapi
 * /api/hunts/{id}/publish:
 *   post:
 *     tags: [Hunts]
 *     summary: Publish a draft Hunt (draft to published)
 *     description: Requires the Hunt-specific organizer role, draft state, and complete persisted General Setup, template snapshot, and supported pilot options. Hunts containing customExercises cannot be published until server gameplay delivery and answer validation are implemented (422 hunt_not_ready).
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { description: Updated Hunt, content: { application/json: { schema: { $ref: '#/components/schemas/Hunt' } } } }
 *       401: { $ref: '#/components/responses/HuntUnauthorized' }
 *       403: { $ref: '#/components/responses/HuntForbidden' }
 *       404: { $ref: '#/components/responses/HuntNotFound' }
 *       409: { $ref: '#/components/responses/InvalidHuntState' }
 *       422:
 *         description: Hunt exists and is a draft but its required persisted setup is incomplete
 *         content: { application/json: { schema: { $ref: '#/components/schemas/HuntNotReadyError' } } }
 */
/**
 * @openapi
 * /api/hunts/{id}/start:
 *   post:
 *     tags: [Hunts]
 *     summary: Start a published Hunt (published to active)
 *     description: Requires the Hunt-specific organizer role and the required current state.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { description: Updated Hunt, content: { application/json: { schema: { $ref: '#/components/schemas/Hunt' } } } }
 *       401: { $ref: '#/components/responses/HuntUnauthorized' }
 *       403: { $ref: '#/components/responses/HuntForbidden' }
 *       404: { $ref: '#/components/responses/HuntNotFound' }
 *       409: { $ref: '#/components/responses/InvalidHuntState' }
 */
/**
 * @openapi
 * /api/hunts/{id}/pause:
 *   post:
 *     tags: [Hunts]
 *     summary: Pause an active Hunt (active to paused)
 *     description: Requires the Hunt-specific organizer role and the required current state.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { description: Updated Hunt, content: { application/json: { schema: { $ref: '#/components/schemas/Hunt' } } } }
 *       401: { $ref: '#/components/responses/HuntUnauthorized' }
 *       403: { $ref: '#/components/responses/HuntForbidden' }
 *       404: { $ref: '#/components/responses/HuntNotFound' }
 *       409: { $ref: '#/components/responses/InvalidHuntState' }
 */
/**
 * @openapi
 * /api/hunts/{id}/resume:
 *   post:
 *     tags: [Hunts]
 *     summary: Resume a paused Hunt (paused to active)
 *     description: Requires the Hunt-specific organizer role and the required current state.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { description: Updated Hunt, content: { application/json: { schema: { $ref: '#/components/schemas/Hunt' } } } }
 *       401: { $ref: '#/components/responses/HuntUnauthorized' }
 *       403: { $ref: '#/components/responses/HuntForbidden' }
 *       404: { $ref: '#/components/responses/HuntNotFound' }
 *       409: { $ref: '#/components/responses/InvalidHuntState' }
 */
/**
 * @openapi
 * /api/hunts/{id}/cancel:
 *   post:
 *     tags: [Hunts]
 *     summary: Cancel a draft, published, active, or paused Hunt
 *     description: Requires the Hunt-specific organizer role and the required current state.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { description: Updated Hunt, content: { application/json: { schema: { $ref: '#/components/schemas/Hunt' } } } }
 *       401: { $ref: '#/components/responses/HuntUnauthorized' }
 *       403: { $ref: '#/components/responses/HuntForbidden' }
 *       404: { $ref: '#/components/responses/HuntNotFound' }
 *       409: { $ref: '#/components/responses/InvalidHuntState' }
 */
/**
 * @openapi
 * /api/hunts/{id}/finish:
 *   post:
 *     tags: [Hunts]
 *     summary: Finish an active or paused Hunt
 *     description: Requires the Hunt-specific organizer role and the required current state.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { description: Updated Hunt, content: { application/json: { schema: { $ref: '#/components/schemas/Hunt' } } } }
 *       401: { $ref: '#/components/responses/HuntUnauthorized' }
 *       403: { $ref: '#/components/responses/HuntForbidden' }
 *       404: { $ref: '#/components/responses/HuntNotFound' }
 *       409: { $ref: '#/components/responses/InvalidHuntState' }
 */
router.post('/:id/:action', requireAuth, async (req: AuthRequest, res) => {
  const id = String(req.params.id);
  const actionName = String(req.params.action);
  if (!isLifecycleAction(actionName)) return res.status(404).json({ error: 'not_found' });
  const action = lifecycleActions[actionName];
  const hunt = await Hunt.findById(id);
  if (!hunt) return res.status(404).json({ error: 'not_found' });
  if (!(await HuntRoles.hasRole(id, req.user!.id, 'organizer'))) {
    return res.status(403).json({ error: 'forbidden' });
  }
  if (String(req.params.action) === 'publish' && hunt.status !== 'draft') {
    return res.status(409).json({ error: 'invalid_hunt_state' });
  }
  if (String(req.params.action) === 'publish') {
    // Publishing is authoritative on persisted setup; frontend readiness is UX only.
    const readiness = validateHuntForPublish(hunt);
    // A blocked prize or retired Special Award type must be replaced before participants can join.
    const issues = [...readiness.issues, ...await HuntReward.publishIssues(pool, id)];
    if (issues.length) return res.status(422).json({ error: 'hunt_not_ready', issues });
  }
  if (String(req.params.action) === 'publish') {
    const result = await Hunt.publishDraft(id);
    if (result.issues) return res.status(422).json({ error: 'hunt_not_ready', issues: result.issues });
    if (!result.hunt) return res.status(409).json({ error: 'invalid_hunt_state' });
    return res.json(result.hunt);
  }
  if (actionName === 'finish') {
    // Closing locks scores, ranks and allocates prizes together with the status change.
    if (!await HuntResults.close(id, 'organizer', req.user!)) return res.status(409).json({ error: 'invalid_hunt_state' });
    return res.json(await Hunt.findById(id));
  }
  const updated = await Hunt.transitionStatus({ id, ...action });
  if (!updated) return res.status(409).json({ error: 'invalid_hunt_state' });
  return res.json(updated);
});


/**
 * @openapi
 * /api/hunts/{id}/checkpoint-radii:
 *   patch:
 *     tags: [Hunts]
 *     summary: Override saved checkpoint radii in a Hunt draft
 *     description: Hunt-specific Organizer only. Sparse atomic updates to execution configuration, never the source Template. Requires the selected key/version; all non-draft states are frozen. Existing 5–500 m compatibility bounds retained; proposed 10–100 m is unapproved. FinishPoint uses integer metres. No GPS grants.
 *     security: [{ bearerAuth: [] }]
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             additionalProperties: false
 *             required: [templateKey, templateVersion, radii]
 *             properties:
 *               templateKey: { type: string }
 *               templateVersion: { type: integer, minimum: 1 }
 *               radii:
 *                 $ref: '#/components/schemas/CheckpointRadiiPatch'
 *     responses:
 *       200: { description: Hunt with effective checkpointRadiusConfiguration, content: { application/json: { schema: { $ref: '#/components/schemas/Hunt' } } } }
 *       400: { description: invalid_radius_configuration }
 *       401: { description: Authentication required }
 *       403: { description: Hunt Organizer role required }
 *       404: { description: Hunt not found }
 *       409: { description: invalid_hunt_state, template_selection_stale or execution_configuration_pinned }
 *       422: { description: checkpoint_geography_unavailable }
 * components:
 *   schemas:
 *     CheckpointRadiiPatch:
 *       type: object
 *       additionalProperties: false
 *       minProperties: 1
 *       properties:
 *         checkpointPositions:
 *           type: array
 *           minItems: 1
 *           maxItems: 20
 *           items:
 *             type: object
 *             additionalProperties: false
 *             required: [checkpointNumber, radiusMeters]
 *             properties:
 *               checkpointNumber: { type: integer, minimum: 1, maximum: 20 }
 *               radiusMeters: { type: number, minimum: 5, maximum: 500 }
 *         finishPoint:
 *           type: object
 *           additionalProperties: false
 *           required: [radiusMeters]
 *           properties:
 *             radiusMeters: { type: integer, minimum: 5, maximum: 500 }
 */
router.patch('/:id/checkpoint-radii', requireAuth, async (req: AuthRequest, res, next) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).sort().join(',') !== 'radii,templateKey,templateVersion'
    || typeof body.templateKey !== 'string' || !body.templateKey
    || !Number.isSafeInteger(body.templateVersion) || body.templateVersion < 1 || !validRadiusPatch(body.radii))
    return res.status(400).json({ error: 'invalid_radius_configuration' });
  try {
    return res.json(await configureHuntRadii(String(req.params.id), req.user!.id, body.templateKey, body.templateVersion, body.radii));
  } catch (error) {
    if (error instanceof LocalSelectionError) return res.status(error.status).json({ error: error.code });
    next(error);
  }
});

export const huntsRouter = router;
