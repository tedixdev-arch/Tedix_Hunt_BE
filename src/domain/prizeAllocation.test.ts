import { describe, expect, it } from 'vitest';
import { allocatePrizes, ceremonySchedule, rankCompetitors, type Competitor, type PlaceConfig, type SpecialConfig } from './prizeAllocation.js';
import { prizeFitsHunt, reservedUnits } from './prizes.js';

const team = (id: string, score: number, extra: Partial<Competitor> = {}): Competitor => ({
  competitorId: id, displayName: `Team ${id}`, score, finishedAt: null, order: 0, teamCorrect: 0, teamAttempts: 0,
  personalCorrect: 0, personalAttempts: 0, memberIds: [`${id}1`, `${id}2`, `${id}3`], ...extra,
});
const prize = { prizeId: null, prizeDescription: null, prizeKind: 'physical' as const, prizeUnavailable: false,
  distribution: 'shared' as const, quantity: 1, logisticsMethod: null, logisticsInstructions: null };
const place = (n: number, extra: Partial<PlaceConfig> = {}): PlaceConfig => ({ ...prize, id: `p${n}`, place: n, prizeName: `Prize ${n}`, ...extra });
const special = (id: string, metric: SpecialConfig['metric'], extra: Partial<SpecialConfig> = {}): SpecialConfig => ({
  ...prize, id, typeKey: id, typeName: id, metric, minAttempts: 1, winners: 1, eligibleTopPercent: null, prizeName: `Special ${id}`, ...extra });

describe('prize allocation', () => {
  it('ranks by score, then earlier finish, then earlier join, with distinct ranks', () => {
    const ranked = rankCompetitors([
      team('a', 80, { finishedAt: new Date('2026-01-01T10:30:00Z'), order: 1 }),
      team('b', 90),
      team('c', 80, { finishedAt: new Date('2026-01-01T10:10:00Z'), order: 2 }),
      team('d', 80, { order: 0 }),
    ]);
    expect(ranked.map(c => [c.competitorId, c.rank])).toEqual([['b', 1], ['c', 2], ['a', 3], ['d', 4]]);
  });

  it('gives place awards by rank and Special Awards to the next eligible competitor, never twice', () => {
    // A wins 1st and also has the best Team accuracy: the Special Award goes to the next most accurate team.
    const ranked = rankCompetitors([
      team('a', 100, { teamCorrect: 5, teamAttempts: 5 }),
      team('b', 90, { teamCorrect: 4, teamAttempts: 5 }),
      team('c', 80, { teamCorrect: 4, teamAttempts: 4 }),
      team('d', 70, { teamCorrect: 1, teamAttempts: 4 }),
    ]);
    const awards = allocatePrizes(ranked, [place(1), place(2)], [special('team', 'team_accuracy')]);
    expect(awards.map(a => [a.awardName, a.winnerName, a.status])).toEqual([
      ['1st place', 'Team a', 'awarded'], ['2nd place', 'Team b', 'awarded'], ['team', 'Team c', 'awarded']]);
    expect(awards[2].accuracy).toBe(1);
    expect(awards.map(a => a.revealOrder)).toEqual([1, 2, 3]);
  });

  it('breaks accuracy ties by more correct answers, then rank, and honours minimum attempts and top percent', () => {
    const ranked = rankCompetitors([
      team('a', 100), team('b', 90, { personalCorrect: 2, personalAttempts: 2 }),
      team('c', 80, { personalCorrect: 4, personalAttempts: 4 }), team('d', 70, { personalCorrect: 9, personalAttempts: 9 }),
    ]);
    expect(allocatePrizes(ranked, [], [special('s', 'personal_accuracy')])[0].winnerName).toBe('Team d');
    expect(allocatePrizes(ranked, [], [special('s', 'personal_accuracy', { eligibleTopPercent: 75 })])[0].winnerName).toBe('Team c');
    expect(allocatePrizes(ranked, [], [special('s', 'personal_accuracy', { minAttempts: 10 })])[0])
      .toMatchObject({ status: 'unfilled', statusReason: 'no_eligible_competitor', unitsTotal: 0 });
    const two = allocatePrizes(ranked, [], [special('s', 'personal_accuracy', { winners: 2 })]);
    expect(two.map(a => [a.slot, a.winnerName])).toEqual([[1, 'Team d'], [2, 'Team c']]);
  });

  it('counts per-member units, withholds blocked prizes and leaves unreachable places unfilled', () => {
    const ranked = rankCompetitors([team('a', 10), team('b', 5)]);
    const awards = allocatePrizes(ranked, [
      place(1, { distribution: 'per_member', quantity: 2 }), place(2, { prizeUnavailable: true }), place(3),
    ], [special('retired', null)]);
    expect(awards[0]).toMatchObject({ status: 'awarded', unitsTotal: 6, quantity: 2 });
    expect(awards[1]).toMatchObject({ status: 'withheld', statusReason: 'prize_unavailable', competitorId: null });
    expect(awards[2]).toMatchObject({ status: 'unfilled', statusReason: 'no_competitor_at_rank' });
    expect(awards[3]).toMatchObject({ status: 'unfilled', statusReason: 'award_type_unavailable' });
  });

  it('builds the client ceremony timeline for ten places and four Special Awards, and a shorter one for fewer', () => {
    const { steps, finalAt } = ceremonySchedule(12, ['s1', 's2', 's3', 's4']);
    expect(steps.filter(s => s.type === 'place').map(s => [s.rank, s.at])).toEqual([
      [10, 10], [9, 12], [8, 14], [7, 16], [6, 18], [5, 23], [4, 28], [3, 33], [2, 38], [1, 43]]);
    expect(steps.filter(s => s.type === 'special').map(s => s.at)).toEqual([48, 53, 58, 63]);
    expect(finalAt).toBe(68);
    expect(ceremonySchedule(3, []).steps.filter(s => s.type === 'place').map(s => [s.rank, s.at])).toEqual([[3, 10], [2, 15], [1, 20]]);
  });
});

describe('prize scope and stock', () => {
  const hunt = { id: 'h1', organizationId: 'school7', country: 'Romania', region: 'Cluj', city: 'Cluj-Napoca' };
  const base = { pool: 'dedicated' as const, status: 'active' as const, scopeCountry: null, scopeRegion: null, scopeCity: null,
    scopeOrganizationId: null, scopeHuntId: null, ownerOrganizationId: null };
  it('limits Dedicated prizes to every scope they name', () => {
    expect(prizeFitsHunt({ ...base, pool: 'general' }, hunt)).toBe(true);
    expect(prizeFitsHunt({ ...base, scopeRegion: 'cluj' }, hunt)).toBe(true);
    expect(prizeFitsHunt({ ...base, scopeCity: 'Cluj-Napoca', scopeOrganizationId: 'school7' }, hunt)).toBe(true);
    expect(prizeFitsHunt({ ...base, scopeCity: 'Cluj-Napoca', scopeOrganizationId: 'agency' }, hunt)).toBe(false);
    expect(prizeFitsHunt({ ...base, scopeCity: 'Oradea' }, hunt)).toBe(false);
    expect(prizeFitsHunt({ ...base, scopeHuntId: 'h2' }, hunt)).toBe(false);
    expect(prizeFitsHunt({ ...base, scopeCity: 'Cluj-Napoca', ownerOrganizationId: 'agency' }, hunt)).toBe(false);
    expect(prizeFitsHunt({ ...base, pool: 'general', status: 'locked' }, hunt)).toBe(false);
  });
  it('reserves one unit per Team slot for per-member prizes', () => {
    expect(reservedUnits({ quantity: 2, distribution: 'per_member', winners: 3 }, { format: 'team', teamSize: 4 })).toBe(24);
    expect(reservedUnits({ quantity: 2, distribution: 'per_member' }, { format: 'solo', teamSize: null })).toBe(2);
  });
});
