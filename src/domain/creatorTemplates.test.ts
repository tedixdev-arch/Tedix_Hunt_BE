import { describe, expect, it } from 'vitest';
import { checkpointGameplayTypes } from './checkpointGameplay.js';
import { signalClujNapocaV1 } from './templates/signalClujNapocaV1.js';
import {
  isTemplateContent,
  isTemplateContentSubmittable,
  NAVIGATION_CLUE_LIMITS,
} from './creatorTemplates.js';

const position = (checkpointNumber: number) => ({
  checkpointNumber,
  name: `Checkpoint ${checkpointNumber}`,
  latitude: 46.7712 + checkpointNumber / 1000,
  longitude: 23.6236 + checkpointNumber / 1000,
  radiusMeters: 25,
});

const content = (configuration: Record<string, unknown>) => ({
  key: 'geo-trail', version: 1, displayName: 'Geo Trail', theme: 'Navigation',
  mission: { name: 'Go' }, configuration: {
    finishPoint: { name: 'City Wall', latitude: 46.78, longitude: 23.64, radiusMeters: 5 },
    ...configuration,
  }, scoring: { startingScore: 100 },
  checkpoints: [
    ...Array.from({ length: typeof configuration.normalCheckpointCount === 'number'
      && configuration.normalCheckpointCount >= 1 && configuration.normalCheckpointCount <= 20
      ? Math.floor(configuration.normalCheckpointCount) : 1 }, (_, index) => ({
      id: `normal-${index + 1}`, checkpoint: index + 1,
    })),
    { id: 'finish', role: 'terminal', kind: 'shared-final-key', teamKind: 'shared-final-key', navigationMode: 'none' },
  ],
});

describe('Creator Template geographic content', () => {
  it.each([1, 6, 20])('accepts normal checkpoint count %i in a progressive draft', (count) => {
    expect(isTemplateContent(content({ normalCheckpointCount: count }), 'geo-trail', 1)).toBe(true);
  });

  it.each([0, 21, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'rejects invalid normal checkpoint count %s',
    (count) => expect(isTemplateContent(
      content({ normalCheckpointCount: count }), 'geo-trail', 1,
    )).toBe(false),
  );

  it('accepts boundary coordinates and an unordered complete normal-checkpoint set', () => {
    const positions = [
      { ...position(2), latitude: 90, longitude: 180, radiusMeters: 500 },
      { ...position(1), latitude: -90, longitude: -180, radiusMeters: 10 },
    ];
    const value = content({ normalCheckpointCount: 2, checkpointPositions: positions });
    expect(isTemplateContent(value, 'geo-trail', 1)).toBe(true);
    expect(isTemplateContentSubmittable(value)).toBe(true);
  });

  it.each([
    ['latitude above range', { latitude: 91 }],
    ['latitude below range', { latitude: -91 }],
    ['longitude above range', { longitude: 181 }],
    ['longitude below range', { longitude: -181 }],
    ['non-finite latitude', { latitude: Number.POSITIVE_INFINITY }],
    ['non-finite longitude', { longitude: Number.NaN }],
  ])('rejects %s', (_case, override) => {
    expect(isTemplateContent(content({
      normalCheckpointCount: 1,
      checkpointPositions: [{ ...position(1), ...override }],
    }), 'geo-trail', 1)).toBe(false);
  });

  it.each([
    ['duplicate numbers', [position(1), position(1)]],
    ['zero', [position(0)]],
    ['FinishPoint as N + 1', [position(1), position(2), position(3)]],
    ['fractional number', [{ ...position(1), checkpointNumber: 1.5 }]],
  ])('rejects %s', (_case, checkpointPositions) => {
    expect(isTemplateContent(content({
      normalCheckpointCount: 2, checkpointPositions,
    }), 'geo-trail', 1)).toBe(false);
  });

  it.each([5, 9, 10, 30, 100, 500])('accepts radius %s metres without alteration', (radiusMeters) => {
    const value = content({
      normalCheckpointCount: 1,
      checkpointPositions: [{ ...position(1), radiusMeters }],
    });
    const original = structuredClone(value);
    expect(isTemplateContent(value, 'geo-trail', 1)).toBe(true);
    expect(isTemplateContentSubmittable(value)).toBe(true);
    expect(value).toEqual(original);
  });

  it.each([
    -1, 0, 4, 4.999, 500.001, 501, Number.NaN,
    Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, '5', null, {}, [],
  ])('rejects invalid radius %s in drafts and submissions', (radiusMeters) => {
    const value = content({
      normalCheckpointCount: 1,
      checkpointPositions: [{ ...position(1), radiusMeters }],
    });
    expect(isTemplateContent(value, 'geo-trail', 1)).toBe(false);
    expect(isTemplateContentSubmittable(value)).toBe(false);
  });

  it('allows incomplete positions in a draft but not at submission', () => {
    const draft = content({ normalCheckpointCount: 3, checkpointPositions: [position(1)] });
    expect(isTemplateContent(draft, 'geo-trail', 1)).toBe(true);
    expect(isTemplateContentSubmittable(draft)).toBe(false);
  });

  it('requires position names and all geographic fields', () => {
    const missingLongitude = { ...position(1) } as Partial<ReturnType<typeof position>>;
    delete missingLongitude.longitude;
    for (const invalid of [
      { ...position(1), name: '   ' },
      { ...position(1), name: 'x'.repeat(101) },
      missingLongitude,
    ]) {
      expect(isTemplateContent(content({
        normalCheckpointCount: 1, checkpointPositions: [invalid],
      }), 'geo-trail', 1)).toBe(false);
    }
  });

  it('keeps legacy Creator and platform Signal-shaped content compatible', () => {
    const legacy = content({ durationMinutes: 45, finishPoint: undefined });
    expect(isTemplateContent(legacy, 'geo-trail', 1)).toBe(true);
    expect(isTemplateContentSubmittable(legacy)).toBe(true);

    const signalShape = signalClujNapocaV1;
    expect(isTemplateContent(signalShape, signalShape.key, 1)).toBe(true);
    expect(isTemplateContentSubmittable(signalShape)).toBe(true);
  });
});

describe('FinishPoint geography', () => {
  const finishPoint = { name: ' City Wall ', latitude: 46.778123, longitude: 23.641234, radiusMeters: 17 };
  const geographic = (finish: unknown) => content({
    normalCheckpointCount: 1, checkpointPositions: [position(1)], finishPoint: finish,
  });

  it('allows omission in drafts but requires FinishPoint at geographic submission without defaulting', () => {
    const draft = geographic(undefined);
    expect(isTemplateContent(draft, 'geo-trail', 1)).toBe(true);
    expect(isTemplateContentSubmittable(draft)).toBe(false);
    expect(draft.configuration.finishPoint).toBeUndefined();
  });

  it.each([5, 500])('preserves valid FinishPoint with radius %i and excludes it from normal count', (radiusMeters) => {
    const value = geographic({ ...finishPoint, radiusMeters });
    const original = structuredClone(value);
    expect(isTemplateContent(value, 'geo-trail', 1)).toBe(true);
    expect(isTemplateContentSubmittable(value)).toBe(true);
    expect(value).toEqual(original);
    expect(value.configuration).toMatchObject({ normalCheckpointCount: 1 });
    expect(value.configuration).toMatchObject({ checkpointPositions: [position(1)] });
  });

  it.each([
    { latitude: -91 }, { latitude: 91 }, { latitude: Number.NaN }, { latitude: Infinity },
    { longitude: -181 }, { longitude: 181 }, { longitude: -Infinity }, { longitude: '23' },
    { radiusMeters: 4 }, { radiusMeters: 501 }, { radiusMeters: 5.5 }, { radiusMeters: '5' },
    { name: '' }, { name: '  ' }, { name: 'x'.repeat(101) },
    { checkpointNumber: 2 },
  ])('rejects invalid or incomplete FinishPoint %# in drafts and submissions', (override) => {
    const value = geographic({ ...finishPoint, ...override });
    expect(isTemplateContent(value, 'geo-trail', 1)).toBe(false);
    expect(isTemplateContentSubmittable(value)).toBe(false);
  });

  it.each([null, [], [finishPoint], [finishPoint, finishPoint], {}])(
    'rejects non-single-object FinishPoint %#', (finish) => {
      expect(isTemplateContent(geographic(finish), 'geo-trail', 1)).toBe(false);
      expect(isTemplateContentSubmittable(geographic(finish))).toBe(false);
    },
  );

  it.each([[-90, -180], [90, 180]])('accepts coordinate boundaries %s, %s', (latitude, longitude) => {
    expect(isTemplateContentSubmittable(geographic({
      ...finishPoint, latitude, longitude, name: 'x'.repeat(100),
    }))).toBe(true);
  });

  it('keeps non-geographic legacy submissions valid without adding FinishPoint', () => {
    const legacy = content({ durationMinutes: 45, finishPoint: undefined });
    const original = structuredClone(legacy);
    expect(isTemplateContent(legacy, 'geo-trail', 1)).toBe(true);
    expect(isTemplateContentSubmittable(legacy)).toBe(true);
    expect(legacy).toEqual(original);
  });
});

describe('Shared terminal checkpoint gameplay', () => {
  const geographic = () => content({ normalCheckpointCount: 1, checkpointPositions: [position(1)] });

  it('requires a terminal only for new geographic submissions and preserves historical content', () => {
    const draft = { ...geographic(), checkpoints: [{ id: 'one' }] };
    const original = structuredClone(draft);
    expect(isTemplateContent(draft, draft.key, 1)).toBe(true);
    expect(isTemplateContentSubmittable(draft)).toBe(false);
    expect(draft).toEqual(original);
    const legacy = { ...draft, configuration: { durationMinutes: 45 } };
    expect(isTemplateContentSubmittable(legacy)).toBe(true);
    const untypedLegacy = { ...legacy, checkpoints: [{ kind: 'historical-custom-type' }] };
    expect(isTemplateContent(untypedLegacy, legacy.key, 1)).toBe(true);
    expect(isTemplateContentSubmittable(untypedLegacy)).toBe(true);
    expect(signalClujNapocaV1.checkpoints[6]).not.toHaveProperty('role');
  });

  it('allows an incomplete terminal draft without inventing mandatory challenges', () => {
    const value = { ...geographic(), checkpoints: [{ role: 'normal', checkpoint: 1 }, { role: 'terminal' }] };
    expect(isTemplateContent(value, value.key, 1)).toBe(true);
    expect(isTemplateContentSubmittable(value)).toBe(true);
    const incomplete = { ...value, configuration: { normalCheckpointCount: 1 } };
    expect(isTemplateContent(incomplete, value.key, 1)).toBe(true);
    expect(isTemplateContentSubmittable(incomplete)).toBe(false);
  });

  it.each(signalClujNapocaV1.checkpoints)('shares the existing gameplay types for $id', (checkpoint) => {
    for (const role of ['normal', 'terminal']) {
      const { checkpoint: number, ...gameplay } = checkpoint;
      const entry = { ...gameplay, role, ...(role === 'normal' ? { checkpoint: 1 } : {}) };
      const value = { ...geographic(), checkpoints: [entry, ...(role === 'normal' ? [{ role: 'terminal' }] : [{ checkpoint: 1 }])] };
      const original = structuredClone(value);
      expect(isTemplateContent(value, value.key, 1)).toBe(true);
      expect(isTemplateContentSubmittable(value)).toBe(true);
      expect(value).toEqual(original);
    }
  });

  it.each(['kind', 'teamKind', 'navigationMode'])('rejects unsupported %s equally for both roles', (field) => {
    for (const role of ['normal', 'terminal']) {
      for (const unsupported of ['new-type', null, 1, {}]) {
        const value = { ...geographic(), checkpoints: [{ role, [field]: unsupported }] };
        expect(isTemplateContent(value, value.key, 1)).toBe(false);
        expect(isTemplateContentSubmittable(value)).toBe(false);
      }
    }
  });

  it('saves Creator navigation clue text and rejects non-text or over-long clue fields', () => {
    const clue = { nextLocation: 'Stone Gate', direction: 'NW', distance: '80 m', navigationClue: 'Follow the narrow lane.' };
    const value = { ...geographic(), checkpoints: [{ role: 'normal', checkpoint: 1, navigationMode: 'compass', ...clue }, { role: 'terminal' }] };
    expect(isTemplateContent(value, value.key, 1)).toBe(true);
    expect(isTemplateContentSubmittable(value)).toBe(true);
    for (const [field, max] of Object.entries(NAVIGATION_CLUE_LIMITS)) {
      for (const invalid of [1, null, {}, 'x'.repeat(max + 1)]) {
        const bad = { ...value, checkpoints: [{ role: 'normal', checkpoint: 1, [field]: invalid }, { role: 'terminal' }] };
        expect(isTemplateContent(bad, value.key, 1), `${field}=${String(invalid).slice(0, 10)}`).toBe(false);
      }
      const atLimit = { ...value, checkpoints: [{ role: 'normal', checkpoint: 1, [field]: 'x'.repeat(max) }, { role: 'terminal' }] };
      expect(isTemplateContent(atLimit, value.key, 1)).toBe(true);
    }
    const withImage = { ...value, checkpoints: [{ role: 'normal', checkpoint: 1, navigationMode: 'landmark', landmarkImageId: '0b5e3a1c-7d2f-4e8a-9c61-2f4d8b7a9e10' }, { role: 'terminal' }] };
    expect(isTemplateContentSubmittable(withImage)).toBe(true);
    for (const invalid of ['not-an-id', '', 7, null, { id: 'x' }, 'data:image/png;base64,AAAA']) {
      const bad = { ...withImage, checkpoints: [{ role: 'normal', checkpoint: 1, landmarkImageId: invalid }, { role: 'terminal' }] };
      expect(isTemplateContent(bad, value.key, 1)).toBe(false);
    }
  });

  it.each([
    [{ role: 'terminal' }, { role: 'terminal' }],
    [{ role: 'finish' }], [{ role: null }], [{ role: 'terminal', checkpoint: 2 }],
    [{ role: 'terminal', checkpointNumber: 2 }],
  ].map((checkpoints) => ({ checkpoints })))('rejects duplicate or invalid terminal definitions %#', ({ checkpoints }) => {
    const value = { ...geographic(), checkpoints };
    expect(isTemplateContent(value, value.key, 1)).toBe(false);
    expect(isTemplateContentSubmittable(value)).toBe(false);
  });
});


describe('Geographic normal gameplay submission consistency', () => {
  const terminal = { id: 'finish', role: 'terminal' };
  const geographic = (checkpoints: Record<string, unknown>[]) => ({
    ...content({ normalCheckpointCount: 2, checkpointPositions: [position(2), position(1)] }),
    checkpoints,
  });

  it('accepts exactly N normal + 1 terminal in any order without mutating identity or roles', () => {
    const value = geographic([terminal, { id: 'two', checkpoint: 2, role: 'normal' }, { id: 'one', checkpoint: 1 }]);
    const original = structuredClone(value);
    expect(isTemplateContentSubmittable(value)).toBe(true);
    expect(value).toEqual(original);
    expect(value.checkpoints[2]).not.toHaveProperty('role');
  });

  it.each([
    ['missing normal', [{ checkpoint: 1 }, terminal]],
    ['extra normal', [{ checkpoint: 1 }, { checkpoint: 2 }, { checkpoint: 3 }, terminal]],
    ['duplicate number', [{ checkpoint: 1 }, { checkpoint: 1 }, terminal]],
    ['out of range', [{ checkpoint: 1 }, { checkpoint: 3 }, terminal]],
    ['zero', [{ checkpoint: 0 }, { checkpoint: 2 }, terminal]],
    ['fractional', [{ checkpoint: 1.5 }, { checkpoint: 2 }, terminal]],
    ['string number', [{ checkpoint: '1' }, { checkpoint: 2 }, terminal]],
    ['missing number', [{ id: 'one' }, { checkpoint: 2 }, terminal]],
    ['geographic alias only', [{ checkpointNumber: 1 }, { checkpoint: 2 }, terminal]],
    ['inconsistent alias', [{ checkpoint: 1, checkpointNumber: 2 }, { checkpoint: 2 }, terminal]],
    ['missing terminal', [{ checkpoint: 1 }, { checkpoint: 2 }]],
  ])('allows progressive drafts but rejects %s at submission', (_case, checkpoints) => {
    const value = geographic(checkpoints);
    const original = structuredClone(value);
    expect(isTemplateContent(value, value.key, 1)).toBe(true);
    expect(isTemplateContentSubmittable(value)).toBe(false);
    expect(value).toEqual(original);
  });

  it('shares exactly the canonical vocabulary for validation and documentation', async () => {
    const { swaggerSpec } = await import('../lib/swagger.js');
    const spec = swaggerSpec as { components: { schemas: { CreatorTemplateContent: {
      properties: { checkpoints: { items: { properties: Record<string, { enum: string[] }> } } };
    } } } };
    for (const [field, supported] of Object.entries(checkpointGameplayTypes)) {
      expect(spec.components.schemas.CreatorTemplateContent.properties.checkpoints.items.properties[field].enum)
        .toEqual(supported);
      expect(supported).toEqual([...new Set(signalClujNapocaV1.checkpoints.map((checkpoint) =>
        (checkpoint as Record<string, unknown>)[field]))]);
    }
  });
});
