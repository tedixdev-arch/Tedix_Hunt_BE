import { customExercise, type CustomExercise } from './customGameplay.js';
import { hasTeamStage } from './gameplay.js';

/**
 * Each checkpoint plays up to two stages. A stage is a custom exercise when its slot has one (Creator-authored or
 * Library-allocated), otherwise the predefined content; Personal (when present) always precedes Team.
 * Single Hunters never have a Team stage, whatever the Template contains.
 */
export type StageSource = CustomExercise | 'predefined' | null;
export const custom = (source: StageSource): source is CustomExercise => typeof source === 'object' && source !== null;

const predefinedPersonal = (entry: Record<string, any> | null) => !!entry && Array.isArray(entry.answerKeys) && entry.answerKeys.length > 0
  && !!entry.correctAnswers && typeof entry.correctAnswers === 'object'
  && entry.answerKeys.every((key: unknown) => typeof key === 'string' && typeof entry.correctAnswers[key] === 'string');

export const stagesOf = (entry: Record<string, any> | null, format: unknown): { personal: StageSource; team: StageSource } => ({
  personal: customExercise(entry, 'personal') ?? (predefinedPersonal(entry) ? 'predefined' : null),
  team: format === 'solo' ? null : customExercise(entry, 'team') ?? (entry && hasTeamStage(entry) ? 'predefined' : null),
});
