import type { Migration } from './types.js';

/**
 * Creator-uploaded reference images (landmark recognition). Immutable and never deleted: Template versions and Hunt
 * snapshots reference them by id (checkpoint `landmarkImageId`), so a running Hunt keeps its images.
 */
export const templateImagesSql = `
CREATE TABLE template_images (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  created_by_user_id UUID NOT NULL REFERENCES users(id),
  content_type TEXT NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/webp')),
  byte_size INTEGER NOT NULL CHECK (byte_size BETWEEN 1 AND 2097152),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  data BYTEA NOT NULL CHECK (octet_length(data) = byte_size),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX template_images_creator_idx ON template_images(created_by_user_id);
`;

const migration: Migration = {
  id: '051_template_images',
  async up(client) { await client.query(templateImagesSql); },
};
export default migration;
