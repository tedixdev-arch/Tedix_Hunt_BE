/**
 * Ranking and prize allocation for a closed Hunt. Pure and deterministic: the same locked inputs always give the same
 * ranking and the same winners, so a close that is retried or read back never changes the outcome.
 *
 * Business rules that still need client confirmation are named in ALLOCATION_POLICY so they can be changed in one place.
 */

export const ALLOCATION_POLICY = {
  revision: 'prize-allocation-1',
  /** Client rule: a team or participant that already won a prize cannot win another in the same Hunt (any prize kind). */
  oneAwardPerCompetitor: true,
  /** Ties in score are broken by earlier finish, then earlier join/formation; ranks are always distinct. */
  tieBreak: 'score_desc_then_earliest_finish_then_earliest_join',
  /** A Team's score is the rounded mean of its real members' scores (Virtual Tedix has no score). */
  teamScore: 'mean_of_members',
  /** Accuracy = correct submitted answers ÷ submitted answers of that stage kind, across the whole Hunt. */
  accuracy: 'correct_over_submitted',
  /** The ceremony reveals at most this many places. */
  ceremonyPlaces: 10,
} as const;

export interface Competitor {
  competitorId: string;
  displayName: string;
  score: number;
  finishedAt: Date | null;
  /** Earlier joins/formations win remaining ties. */
  order: number;
  teamCorrect: number; teamAttempts: number;
  personalCorrect: number; personalAttempts: number;
  /** Participant IDs this competitor stands for (one for Single Hunters, each real member for a Team). */
  memberIds: string[];
}
export interface RankedCompetitor extends Competitor { rank: number }

export type Distribution = 'shared' | 'per_member';
export interface PrizeSource {
  prizeId: string | null;
  prizeName: string;
  prizeDescription: string | null;
  prizeKind: 'physical' | 'virtual';
  /** An inventory prize that Admin blocked (or locked) after configuration is withheld rather than handed out. */
  prizeUnavailable: boolean;
  distribution: Distribution;
  /** Units each recipient receives: the whole Team for a shared prize, each member for a per-member prize. */
  quantity: number;
  logisticsMethod: string | null;
  logisticsInstructions: string | null;
}
export interface PlaceConfig extends PrizeSource { id: string; place: number }
export interface SpecialConfig extends PrizeSource {
  id: string; typeKey: string; typeName: string;
  metric: 'team_accuracy' | 'personal_accuracy' | null;
  minAttempts: number; winners: number; eligibleTopPercent: number | null;
}

export interface AwardDraft extends PrizeSource {
  awardType: 'place' | 'special';
  sourceRewardId: string;
  slot: number;
  place: number | null;
  specialTypeKey: string | null;
  awardName: string;
  status: 'awarded' | 'unfilled' | 'withheld';
  statusReason: string | null;
  competitorId: string | null;
  winnerName: string | null;
  winnerRank: number | null;
  winnerScore: number | null;
  accuracy: number | null;
  unitsTotal: number;
  revealOrder: number;
}

const time = (value: Date | null) => value ? value.getTime() : Number.POSITIVE_INFINITY;

export function rankCompetitors(competitors: Competitor[]): RankedCompetitor[] {
  return [...competitors]
    .sort((a, b) => b.score - a.score || time(a.finishedAt) - time(b.finishedAt) || a.order - b.order
      || a.competitorId.localeCompare(b.competitorId))
    .map((competitor, index) => ({ ...competitor, rank: index + 1 }));
}

export function accuracyOf(competitor: Competitor, metric: 'team_accuracy' | 'personal_accuracy') {
  const [correct, attempts] = metric === 'team_accuracy'
    ? [competitor.teamCorrect, competitor.teamAttempts] : [competitor.personalCorrect, competitor.personalAttempts];
  return { correct, attempts, accuracy: attempts > 0 ? correct / attempts : 0 };
}

export const ordinal = (n: number) =>
  `${n}${n % 10 === 1 && n % 100 !== 11 ? 'st' : n % 10 === 2 && n % 100 !== 12 ? 'nd' : n % 10 === 3 && n % 100 !== 13 ? 'rd' : 'th'}`;

/**
 * Place awards go to the competitor at that rank; Special Awards are then decided in configuration order, each
 * winner slot taking the most accurate competitor that has not won anything yet. Ties in accuracy go to more correct
 * answers, then the better rank.
 */
export function allocatePrizes(ranked: RankedCompetitor[], places: PlaceConfig[], specials: SpecialConfig[]): AwardDraft[] {
  const won = new Set<string>();
  const awards: AwardDraft[] = [];
  const units = (source: PrizeSource, winner: RankedCompetitor) =>
    source.quantity * (source.distribution === 'per_member' ? Math.max(1, winner.memberIds.length) : 1);
  const base = (source: PrizeSource) => ({
    prizeId: source.prizeId, prizeName: source.prizeName, prizeDescription: source.prizeDescription, prizeKind: source.prizeKind,
    prizeUnavailable: source.prizeUnavailable, distribution: source.distribution, quantity: source.quantity,
    logisticsMethod: source.logisticsMethod, logisticsInstructions: source.logisticsInstructions,
  });
  const empty = { competitorId: null, winnerName: null, winnerRank: null, winnerScore: null, accuracy: null, unitsTotal: 0 };

  for (const config of [...places].sort((a, b) => a.place - b.place)) {
    const common = { ...base(config), awardType: 'place' as const, sourceRewardId: config.id, slot: 1, place: config.place,
      specialTypeKey: null, awardName: `${ordinal(config.place)} place`, revealOrder: 0 };
    if (config.prizeUnavailable) { awards.push({ ...common, ...empty, status: 'withheld', statusReason: 'prize_unavailable' }); continue; }
    const winner = ranked.find(c => c.rank === config.place);
    if (!winner || (ALLOCATION_POLICY.oneAwardPerCompetitor && won.has(winner.competitorId))) {
      awards.push({ ...common, ...empty, status: 'unfilled', statusReason: winner ? 'already_awarded' : 'no_competitor_at_rank' });
      continue;
    }
    won.add(winner.competitorId);
    awards.push({ ...common, status: 'awarded', statusReason: null, competitorId: winner.competitorId, winnerName: winner.displayName,
      winnerRank: winner.rank, winnerScore: winner.score, accuracy: null, unitsTotal: units(config, winner) });
  }

  for (const config of specials) {
    for (let slot = 1; slot <= config.winners; slot++) {
      const common = { ...base(config), awardType: 'special' as const, sourceRewardId: config.id, slot, place: null,
        specialTypeKey: config.typeKey, awardName: config.typeName, revealOrder: 0 };
      if (!config.metric) { awards.push({ ...common, ...empty, status: 'unfilled', statusReason: 'award_type_unavailable' }); continue; }
      if (config.prizeUnavailable) { awards.push({ ...common, ...empty, status: 'withheld', statusReason: 'prize_unavailable' }); continue; }
      const cutoff = config.eligibleTopPercent ? Math.ceil(ranked.length * config.eligibleTopPercent / 100) : ranked.length;
      const metric = config.metric;
      const candidates = ranked
        .filter(c => c.rank <= cutoff && !(ALLOCATION_POLICY.oneAwardPerCompetitor && won.has(c.competitorId)))
        .map(c => ({ c, ...accuracyOf(c, metric) }))
        .filter(x => x.attempts >= config.minAttempts)
        .sort((a, b) => b.accuracy - a.accuracy || b.correct - a.correct || a.c.rank - b.c.rank);
      const pick = candidates[0];
      if (!pick) { awards.push({ ...common, ...empty, status: 'unfilled', statusReason: 'no_eligible_competitor' }); continue; }
      won.add(pick.c.competitorId);
      awards.push({ ...common, status: 'awarded', statusReason: null, competitorId: pick.c.competitorId, winnerName: pick.c.displayName,
        winnerRank: pick.c.rank, winnerScore: pick.c.score, accuracy: Math.round(pick.accuracy * 10000) / 10000, unitsTotal: units(config, pick.c) });
    }
  }
  return awards.map((award, index) => ({ ...award, revealOrder: index + 1 }));
}

export interface CeremonyStep { at: number; type: 'intro' | 'countdown' | 'place' | 'special' | 'final'; rank?: number; awardId?: string }

/**
 * Ceremony timeline in seconds from the ceremony start, from the client's example: 0–5 s "scores are locked",
 * 5–10 s countdown, places 10→6 every 2 s, a 5 s pause, then places 5→1 and each Special Award every 5 s.
 * Fewer places simply shorten the timeline; every viewer derives the same steps from the same saved results.
 */
export function ceremonySchedule(rankCount: number, specialAwardIds: string[]): { steps: CeremonyStep[]; finalAt: number } {
  const steps: CeremonyStep[] = [{ at: 0, type: 'intro' }, { at: 5, type: 'countdown' }];
  const shown = Math.min(rankCount, ALLOCATION_POLICY.ceremonyPlaces);
  let at = 10;
  let last = at;
  const lower = Array.from({ length: Math.max(0, shown - 5) }, (_, i) => shown - i);
  for (const rank of lower) { steps.push({ at, type: 'place', rank }); last = at; at += 2; }
  if (lower.length) at = last + 5;
  for (let rank = Math.min(shown, 5); rank >= 1; rank--) { steps.push({ at, type: 'place', rank }); last = at; at += 5; }
  for (const awardId of specialAwardIds) { steps.push({ at, type: 'special', awardId }); last = at; at += 5; }
  const finalAt = steps.length > 2 ? last + 5 : 10;
  steps.push({ at: finalAt, type: 'final' });
  return { steps, finalAt };
}
