import type { CustomExercise } from './customGameplay.js';

type Obj = Record<string, any>;
/** The interaction list whose items are the individual clues of each Team mechanic. */
const clueField: Record<string, string> = {
  'scrambled-word': 'contributions', 'distributed-information': 'facts', hypothesis: 'packets', 'assemble-machine': 'contributions',
  'clue-synthesis': 'clues', 'filter-noise': 'signals', 'shared-final-key': 'contributions',
};

/** Predefined contributions name fictional players ("Maya: LK", "Liam / packet 2: 7"); real members replace them. */
export const clueText = (contribution: string) => {
  const match = /^[^:/]+?\s*(?:\/\s*([^:]+?)\s*)?:\s*([\s\S]+)$/.exec(contribution);
  return match ? `${match[1] ? `${match[1]}: ` : ''}${match[2]}` : contribution;
};

/** Virtual Tedix holds the keys of slots no participant can fill. */
export const VIRTUAL_MEMBER = 'Virtual Tedix';

/**
 * One contributor key per slot: the authored contributions are split over the Team's slots so that together they are
 * always complete (a key may combine several contributions; slots beyond the contributions repeat one).
 */
export const dealKeys = (slots: number, contributions: string[]): string[] =>
  Array.from({ length: contributions.length ? slots : 0 }, (_, slot) => slot < contributions.length
    ? contributions.filter((_, i) => i % slots === slot).join(' · ') : contributions[slot % contributions.length]);

export const customClues = (exercise: CustomExercise, interaction: Obj): string[] =>
  ((interaction[clueField[exercise.type]] ?? []) as Obj[]).map(item => String(item.text ?? item.digits));

/** The accepted answer as teammates should read it (labels instead of internal IDs). */
export function answerText(source: CustomExercise | 'predefined', body: { answer?: string; response?: Obj }): string {
  if (source === 'predefined') return String(body.answer ?? '').trim();
  const r = body.response ?? {}, d = source.interaction;
  const label = (list: Obj[] | undefined, id: string) => String(list?.find(item => item.id === id)?.text ?? id);
  switch (source.type) {
    case 'scrambled-word': return String(r.word).trim();
    case 'distributed-information': return label(d.options, r.optionId);
    case 'assemble-machine': return label(d.frequencies, r.frequencyId);
    case 'filter-noise': return (r.trustedSignalIds as string[]).map(id => label(d.signals, id)).join(', ');
    case 'shared-final-key': return String(r.code);
    default: return String(r.value ?? '').trim();
  }
}
