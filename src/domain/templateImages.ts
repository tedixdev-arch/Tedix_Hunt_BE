/** Landmark reference images uploaded by Creators. Bytes must match the declared type (no SVG or other active content). */
export const TEMPLATE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;
export const TEMPLATE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
export type TemplateImageType = typeof TEMPLATE_IMAGE_TYPES[number];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isImageId = (value: unknown): value is string => typeof value === 'string' && UUID.test(value);

/** Served path for a stored image; the participant and Creator UIs load it with a plain <img>. */
export const templateImagePath = (id: string) => `/api/images/${id}`;

/** The declared type, when the leading bytes are really that format; otherwise null. */
export function sniffImage(bytes: Buffer, declared: string): TemplateImageType | null {
  const type = declared.split(';')[0].trim().toLowerCase();
  const starts = (...signature: number[]) => signature.every((byte, i) => bytes[i] === byte);
  if (type === 'image/jpeg' && bytes.length > 3 && starts(0xff, 0xd8, 0xff)) return type;
  if (type === 'image/png' && bytes.length > 8 && starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return type;
  if (type === 'image/webp' && bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return type;
  return null;
}
