import express from 'express';
import { rewardOptions } from '../domain/rewards.js';
import { requireAuth } from '../middleware/auth.js';
import { SpecialAwardType } from '../models/SpecialAwardType.js';

const router = express.Router();

/**
 * @openapi
 * /api/reward-options:
 *   get:
 *     tags: [Rewards]
 *     summary: List Organizer reward configuration options
 *     description: Backend-controlled provider, kind, virtual category, distribution, logistics and the active Admin-defined Special Award types. Prize stock is not exposed here.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       200: { description: Reward configuration metadata, content: { application/json: { schema: { $ref: '#/components/schemas/RewardOptions' } } } }
 *       401: { description: Authentication required, content: { application/json: { schema: { $ref: '#/components/schemas/Error' } } } }
 */
router.get('/', requireAuth, async (_req, res, next) => {
  try {
    const types = await SpecialAwardType.list(true);
    res.json({ ...rewardOptions, specialAwardDefinitions: types.map(t => ({ key: t.key, scope: t.scope, name: t.name, rule: t.rule,
      description: t.description, eligibility: t.eligibility, metric: t.metric })) });
  } catch (error) { next(error); }
});

export const rewardOptionsRouter = router;
