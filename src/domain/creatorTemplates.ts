import { validRadius } from './checkpointRadius.js';
import { validateCustomExercises, hasValidPersistedCustomOwnership } from './customExercises.js';
import { checkpointGameplayTypes } from './checkpointGameplay.js';
import { isImageId } from './templateImages.js';

export type TemplateCategory = 'universal' | 'local';

// Authoritative metadata is never accepted inside extensible content JSON.
export const hasTemplateMetadata = (value: unknown): boolean =>
  isObject(value) && Object.keys(value).some((field) =>
    /^(localityId|localitySnapshot|category|origin|owner.*|createdBy.*|created_by_.*|source.*|submittedVersion|status)$/.test(field));

export type TemplateContent = Record<string, unknown> & { key: string; version: number };

const MIN_NORMAL_CHECKPOINTS = 1;
const MAX_NORMAL_CHECKPOINTS = 20;
const MAX_CHECKPOINT_NAME_LENGTH = 100;

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const isFiniteNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value);

  const SUPPORTED_HUNT_FORMATS = [
    'Single Hunters',
    'Team Hunters',
  ] as const

  const LEGACY_HUNT_FORMAT = 'Single and Team Hunters'

  const hasValidHuntFormat = (
    configuration: Record<string, unknown>,
    allowLegacy = true,
  ): boolean => {
    const format = configuration.format

    // Older templates did not necessarily contain a format.
    if (format === undefined) return true

    return (
      SUPPORTED_HUNT_FORMATS.includes(
        format as typeof SUPPORTED_HUNT_FORMATS[number]
      ) ||
      (allowLegacy && format === LEGACY_HUNT_FORMAT)
    )
  }
  const hasNoTeamGameplay = (
    checkpoints: unknown
  ): boolean => {
    if (!Array.isArray(checkpoints)) return false

    return checkpoints.every(checkpoint => {
      if (!isObject(checkpoint)) return false

      const hasTeamKind =
        checkpoint.teamKind !== undefined

      const hasTeamLibraryAllocation =
        isObject(checkpoint.libraryAllocations) &&
        checkpoint.libraryAllocations.team !== undefined

      const hasTeamCustomExercise =
        isObject(checkpoint.customExercises) &&
        checkpoint.customExercises.team !== undefined

      return (
        !hasTeamKind &&
        !hasTeamLibraryAllocation &&
        !hasTeamCustomExercise
      )
    })
  }

/** New authoring only. Omitted selectors mean Mixed without changing saved artifacts.
 * Keep this separate from isTemplateContent, which also reads historical versions. */
export const hasValidLearningConfiguration = (content: unknown): boolean => {
  if (!isObject(content) || !isObject(content.configuration)) return false;
  const { curriculum, grade } = content.configuration;
  return (curriculum === undefined || curriculum === 'mixed' || curriculum === 'math')
    && (grade === undefined || grade === 'mixed' || grade === '9' || grade === '10'
      || grade === '11' || grade === '12');
};

// Omitted radius is resolved only when persisting a new immutable version.
const hasValidFinishPoint = (value: unknown): boolean =>
  isObject(value) && Object.keys(value).every((key) =>
    ['name', 'latitude', 'longitude', 'radiusMeters'].includes(key))
  && typeof value.name === 'string' && value.name.trim().length > 0
  && value.name.length <= MAX_CHECKPOINT_NAME_LENGTH
  && isFiniteNumber(value.latitude) && value.latitude >= -90 && value.latitude <= 90
  && isFiniteNumber(value.longitude) && value.longitude >= -180 && value.longitude <= 180
  && (value.radiusMeters === undefined || (Number.isInteger(value.radiusMeters) && validRadius(value.radiusMeters)));

const hasValidGeographicDraft = (configuration: Record<string, unknown>): boolean => {
  if (configuration.finishPoint !== undefined && !hasValidFinishPoint(configuration.finishPoint)) {
    return false;
  }
  const count = configuration.normalCheckpointCount;
  const positions = configuration.checkpointPositions;
  const usesGeographicContract = count !== undefined || positions !== undefined;
  if (!usesGeographicContract) return true; // Legacy immutable content remains readable/submittable.
  if (!Number.isInteger(count) || (count as number) < MIN_NORMAL_CHECKPOINTS
    || (count as number) > MAX_NORMAL_CHECKPOINTS) return false;
  if (positions === undefined) return true;
  if (!Array.isArray(positions)) return false;

  const checkpointNumbers = new Set<number>();
  return positions.every((position) => {
    if (!isObject(position)) return false;
    const number = position.checkpointNumber;
    if (!Number.isInteger(number) || (number as number) < 1 || (number as number) > (count as number)
      || checkpointNumbers.has(number as number)) return false;
    checkpointNumbers.add(number as number);
    return typeof position.name === 'string' && position.name.trim().length > 0
      && position.name.length <= MAX_CHECKPOINT_NAME_LENGTH
      && isFiniteNumber(position.latitude) && position.latitude >= -90 && position.latitude <= 90
      && isFiniteNumber(position.longitude) && position.longitude >= -180 && position.longitude <= 180
      && (position.radiusMeters === undefined || validRadius(position.radiusMeters));
  });
};

// The existing flat checkpoint fields are shared by normal and terminal gameplay.
// Omitted challenge/navigation fields remain optional, as in the original Creator contract.
/**
 * Creator-authored navigation clue toward the NEXT checkpoint (participants see it once this checkpoint is
 * completed). Optional plain text; the same flat fields the canonical Signal content uses.
 */
export const NAVIGATION_CLUE_LIMITS = { nextLocation: 100, direction: 40, distance: 40, navigationClue: 500 } as const;
// landmarkImageId: an uploaded reference image (POST /api/creator/images) shown with this clue.
const hasValidNavigationClue = (checkpoint: Record<string, unknown>): boolean =>
  Object.entries(NAVIGATION_CLUE_LIMITS).every(([field, max]) =>
    checkpoint[field] === undefined || (typeof checkpoint[field] === 'string' && (checkpoint[field] as string).length <= max))
  && (checkpoint.landmarkImageId === undefined || isImageId(checkpoint.landmarkImageId));

const hasValidCheckpointGameplay = (checkpoint: Record<string, unknown>): boolean => {
  return Object.entries(checkpointGameplayTypes).every(([field, types]) =>
    checkpoint[field] === undefined || (typeof checkpoint[field] === 'string'
      && types.includes(checkpoint[field] as string))) && hasValidNavigationClue(checkpoint);
};

// const hasValidGameplayDraft = (checkpoints: unknown, validateTypes = true): checkpoints is Record<string, unknown>[] => {
//   if (!Array.isArray(checkpoints) || checkpoints.length === 0 || !checkpoints.every(isObject)) return false;
//   const terminal = checkpoints.filter((checkpoint) => checkpoint.role === 'terminal');
//   if (terminal.length > 1) return false;
//   return checkpoints.every((checkpoint) =>
//     (checkpoint.role === undefined || checkpoint.role === 'normal' || checkpoint.role === 'terminal')
//     && (checkpoint.role !== 'terminal' || (checkpoint.checkpoint === undefined && checkpoint.checkpointNumber === undefined))
//     && (!validateTypes || hasValidCheckpointGameplay(checkpoint)));
// };

const hasValidGameplayDraft = (
  checkpoints: unknown,
  validateTypes = true,
  format?: unknown
): checkpoints is Record<string, unknown>[] => {
  if (
    !Array.isArray(checkpoints) ||
    checkpoints.length === 0 ||
    !checkpoints.every(isObject)
  ) {
    return false
  }

  const terminal = checkpoints.filter(
    checkpoint => checkpoint.role === 'terminal'
  )

  if (terminal.length > 1) return false

  // Single Hunters cannot contain any team-specific gameplay.
  if (
    format === 'Single Hunters' &&
    !hasNoTeamGameplay(checkpoints)
  ) {
    return false
  }

  return checkpoints.every(checkpoint =>
    (
      checkpoint.role === undefined ||
      checkpoint.role === 'normal' ||
      checkpoint.role === 'terminal'
    ) &&
    (
      checkpoint.role !== 'terminal' ||
      (
        checkpoint.checkpoint === undefined &&
        checkpoint.checkpointNumber === undefined
      )
    ) &&
    (
      !validateTypes ||
      hasValidCheckpointGameplay(checkpoint)
    )
  )
}
// Legacy non-geographic JSON had no typed gameplay validation; explicit roles opt into it.
const usesGameplayContract = (value: Record<string, unknown>): boolean => {
  const configuration = value.configuration as Record<string, unknown>;
  return configuration.normalCheckpointCount !== undefined || configuration.checkpointPositions !== undefined
    || (Array.isArray(value.checkpoints) && value.checkpoints.some((checkpoint) =>
      isObject(checkpoint) && checkpoint.role !== undefined));
};

export const normalizeTemplateKey = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const key = value.trim().toLowerCase();
  return /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) && key.length <= 100 ? key : null;
};

export const isTemplateContent = (
  value: unknown,
  key: string,
  expectedVersion: number,
): value is TemplateContent => {
  if (hasTemplateMetadata(value) || validateCustomExercises(value).length) return false;
  if (!Number.isInteger(expectedVersion) || expectedVersion < 1) return false;
  if (!isObject(value) || value.key !== key || value.version !== expectedVersion) return false;
  if (typeof value.displayName !== 'string' || value.displayName.trim() === '') return false;
  if (typeof value.theme !== 'string' || value.theme.trim() === '') return false;
  if (!isObject(value.mission) || Object.keys(value.mission).length === 0) return false;
  if (!isObject(value.configuration) || Object.keys(value.configuration).length === 0
    || !hasValidGeographicDraft(value.configuration) || !hasValidHuntFormat(value.configuration, true)) return false;
  if (!isObject(value.scoring) || Object.keys(value.scoring).length === 0) return false;
  return hasValidGameplayDraft(value.checkpoints, usesGameplayContract(value), value.configuration.format);
};

export const isTemplateContentV1 = (value: unknown, key: string): value is TemplateContent =>
  isTemplateContent(value, key, 1);

/**
 * Drafts may progressively collect positions, but a submitted geographic contract must describe
 * every normal checkpoint exactly once and one FinishPoint, except Universal route geography
 * is optional. Counted gameplay remains complete for every category. Feature 6 never contributes to N.
 */
export const isTemplateContentSubmittable = (value: unknown, category: TemplateCategory | null = null): value is TemplateContent => {
  if (!isObject(value) || !isObject(value.configuration) || !hasValidPersistedCustomOwnership(value)) return false;
  const { normalCheckpointCount: count, checkpointPositions: positions } = value.configuration;
  if (
    !hasValidGeographicDraft(value.configuration) ||
    !hasValidHuntFormat(value.configuration, false) ||
    !hasValidGameplayDraft(
      value.checkpoints,
      usesGameplayContract(value),
      value.configuration.format
    )
  ) {
    return false
  }
  if (category === 'local' && count === undefined) return false;
  if (count === undefined && positions === undefined) return true; // Universal or legacy content without a geographic contract.
  if (!Number.isInteger(count)) return false;
  if (category !== 'universal' && (!hasValidFinishPoint(value.configuration.finishPoint)
    || !Array.isArray(positions) || positions.length !== count)) return false;
  // Enforce new authoring only at submission; never infer roles or rewrite old versions/snapshots.
  if (value.checkpoints.filter((checkpoint) => checkpoint.role === 'terminal').length !== 1) return false;
  const normal = value.checkpoints.filter((checkpoint) => checkpoint.role !== 'terminal');
  if (normal.length !== count) return false;
  // Gameplay uses the existing `checkpoint`; geography uses `checkpointNumber` for the same 1..N.
  // Check completeness only at submission, allowing progressive draft authoring without defaults.
  const numbers = new Set<number>();
  return normal.every((checkpoint) => {
    const number = checkpoint.checkpoint;
    if (!Number.isInteger(number) || (number as number) < 1 || (number as number) > (count as number)
      || numbers.has(number as number)) return false;
    numbers.add(number as number);
    return checkpoint.checkpointNumber === undefined || checkpoint.checkpointNumber === number;
  });
};
