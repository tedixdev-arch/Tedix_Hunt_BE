import { createHash } from 'node:crypto';
import express, { Router, type NextFunction, type Response } from 'express';
import { pool } from '../lib/postgres.js';
import { requireAuth, requireRole, type AuthRequest } from '../middleware/auth.js';
import { isImageId, sniffImage, templateImagePath, TEMPLATE_IMAGE_MAX_BYTES, TEMPLATE_IMAGE_TYPES } from '../domain/templateImages.js';

/**
 * @openapi
 * /api/creator/images:
 *   post:
 *     tags: [Creator Templates]
 *     summary: Upload a landmark reference image
 *     description: Raw JPEG, PNG or WebP body (Content-Type must match the bytes), at most 2 MB. Returns an id to save on a checkpoint as landmarkImageId. Images are immutable and never deleted because Template versions and Hunt snapshots reference them.
 *     security: [{ bearerAuth: [] }]
 *     requestBody:
 *       required: true
 *       content:
 *         image/jpeg: { schema: { type: string, format: binary } }
 *         image/png: { schema: { type: string, format: binary } }
 *         image/webp: { schema: { type: string, format: binary } }
 *     responses:
 *       201: { description: '{ id, url, contentType, byteSize }' }
 *       400: { description: invalid_image (empty, unsupported type or bytes not matching the type) }
 *       413: { description: image_too_large }
 * /api/images/{id}:
 *   get:
 *     tags: [Creator Templates]
 *     summary: Read a stored reference image
 *     description: Public, immutable and cacheable. Ids are random UUIDs that participants only receive with the navigation clue they have unlocked.
 *     parameters: [{ in: path, name: id, required: true, schema: { type: string, format: uuid } }]
 *     responses:
 *       200: { description: The image bytes }
 *       404: { description: not_found }
 */
export const creatorImagesRouter = Router();
export const imagesRouter = Router();

const raw = express.raw({ type: [...TEMPLATE_IMAGE_TYPES], limit: TEMPLATE_IMAGE_MAX_BYTES });

creatorImagesRouter.post('/', requireAuth, requireRole('creator'), (req: AuthRequest, res: Response, next: NextFunction) => raw(req, res, error => {
  if (error?.type === 'entity.too.large') return void res.status(413).json({ error: 'image_too_large' });
  if (error) return next(error);
  next();
}), async (req: AuthRequest, res, next) => {
  try {
    const bytes = Buffer.isBuffer(req.body) ? req.body : null;
    const type = bytes && bytes.length ? sniffImage(bytes, req.headers['content-type'] ?? '') : null;
    if (!bytes || !type) return res.status(400).json({ error: 'invalid_image' });
    const { rows } = await pool.query(`INSERT INTO template_images(created_by_user_id, content_type, byte_size, sha256, data)
      VALUES($1,$2,$3,$4,$5) RETURNING id`, [req.user!.id, type, bytes.length, createHash('sha256').update(bytes).digest('hex'), bytes]);
    res.status(201).json({ id: rows[0].id, url: templateImagePath(rows[0].id), contentType: type, byteSize: bytes.length });
  } catch (error) { next(error); }
});

imagesRouter.get('/:id', async (req, res, next) => {
  try {
    if (!isImageId(req.params.id)) return res.status(404).json({ error: 'not_found' });
    const { rows } = await pool.query('SELECT content_type, sha256, data FROM template_images WHERE id=$1', [req.params.id]);
    if (!rows[0]) return res.status(404).json({ error: 'not_found' });
    res.set({ 'Content-Type': rows[0].content_type, 'Cache-Control': 'public, max-age=31536000, immutable', ETag: `"${rows[0].sha256}"`,
      'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'", 'Cross-Origin-Resource-Policy': 'cross-origin' });
    res.send(rows[0].data);
  } catch (error) { next(error); }
});
