/** Prize inventory rules shared by the Prize model, the Hunt reward routes and the results service. */

export const prizePools = [
  { key: 'general', label: 'General pool' },
  { key: 'dedicated', label: 'Dedicated pool' },
] as const;
export const prizeStatuses = ['active', 'locked', 'blocked'] as const;
export const prizeDistributions = [
  { key: 'shared', label: 'One shared prize for the whole team' },
  { key: 'per_member', label: 'One unit for each team member' },
] as const;
export const logisticsMethods = [
  { key: 'pickup', label: 'Collect in person' },
  { key: 'organization_pickup', label: 'Collect from the school or organization' },
  { key: 'delivery', label: 'Direct delivery' },
  { key: 'digital', label: 'Digital voucher or reward' },
  { key: 'custom', label: 'Custom instructions' },
] as const;
export const claimStatuses = ['pending', 'ready', 'handed_over', 'delivered', 'cancelled'] as const;

export type PrizePool = typeof prizePools[number]['key'];
export type PrizeStatus = typeof prizeStatuses[number];
export type PrizeDistribution = typeof prizeDistributions[number]['key'];
export type LogisticsMethod = typeof logisticsMethods[number]['key'];
export type ClaimStatus = typeof claimStatuses[number];

export const isPrizePool = (v: unknown): v is PrizePool => prizePools.some(p => p.key === v);
export const isDistribution = (v: unknown): v is PrizeDistribution => prizeDistributions.some(d => d.key === v);
export const isLogisticsMethod = (v: unknown): v is LogisticsMethod => logisticsMethods.some(m => m.key === v);
export const isClaimStatus = (v: unknown): v is ClaimStatus => (claimStatuses as readonly unknown[]).includes(v);

export interface PrizeScope {
  pool: PrizePool;
  status: PrizeStatus;
  scopeCountry: string | null; scopeRegion: string | null; scopeCity: string | null;
  scopeOrganizationId: string | null; scopeHuntId: string | null;
  /** Organization that created a Dedicated prize; null for Admin-created prizes. */
  ownerOrganizationId: string | null;
}
export interface HuntPlace { id: string; organizationId: string; country: string | null; region: string | null; city: string | null }

/**
 * A Hunt's place for prize scope matching: its own country/region/city, else its Template locality snapshot
 * (Hunts created from a Template often keep only the snapshot). Selects id, organization_id, country, region, city.
 */
export const huntPlaceSql = (alias = 'h') => `${alias}.id, ${alias}.organization_id,
  COALESCE(NULLIF(${alias}.country,''), ${alias}.template_locality_snapshot->>'countryDisplayName') AS country,
  COALESCE(NULLIF(${alias}.region,''), ${alias}.template_locality_snapshot->>'administrativeContext') AS region,
  COALESCE(NULLIF(${alias}.city,''), ${alias}.template_locality_snapshot->>'name') AS city`;

const same = (a: string | null, b: string | null) => (a ?? '').trim().toLocaleLowerCase() === (b ?? '').trim().toLocaleLowerCase();

/**
 * A prize may be configured on a Hunt only while active, and a Dedicated prize only inside every scope it names.
 * An Organizer's own Dedicated prize stays inside its organization even when its scope is a whole city or county.
 */
export function prizeFitsHunt(prize: PrizeScope, hunt: HuntPlace): boolean {
  if (prize.status !== 'active') return false;
  if (prize.pool === 'general') return true;
  if (prize.ownerOrganizationId && prize.ownerOrganizationId !== hunt.organizationId) return false;
  return (!prize.scopeCountry || same(prize.scopeCountry, hunt.country))
    && (!prize.scopeRegion || same(prize.scopeRegion, hunt.region))
    && (!prize.scopeCity || same(prize.scopeCity, hunt.city))
    && (!prize.scopeOrganizationId || prize.scopeOrganizationId === hunt.organizationId)
    && (!prize.scopeHuntId || prize.scopeHuntId === hunt.id);
}

/** Units a configured reward row holds back from stock: per-member prizes reserve one unit per Team slot. */
export const reservedUnits = (row: { quantity: number; distribution: string; winners?: number }, hunt: { format: string | null; teamSize: number | null }) =>
  row.quantity * (row.winners ?? 1) * (row.distribution === 'per_member' && hunt.format === 'team' ? hunt.teamSize ?? 4 : 1);

/**
 * Units of one prize already committed: reward rows of Hunts that are not cancelled and not yet closed, plus units
 * actually awarded by closed Hunts. Parameters: $1 prize ID, $2 reward row to leave out (being edited) or NULL.
 */
export const usedUnitsSql = `
  SELECT COALESCE(sum(units),0)::int AS used FROM (
    SELECT r.quantity * CASE WHEN r.distribution='per_member' AND h.hunt_format='team' THEN COALESCE(h.team_size,4) ELSE 1 END AS units
      FROM hunt_leaderboard_rewards r JOIN hunts h ON h.id=r.hunt_id
      WHERE r.prize_id=$1 AND r.id IS DISTINCT FROM $2::uuid AND h.status <> 'cancelled'
        AND NOT EXISTS (SELECT 1 FROM hunt_results x WHERE x.hunt_id=h.id)
    UNION ALL
    SELECT s.quantity * s.winners * CASE WHEN s.distribution='per_member' AND h.hunt_format='team' THEN COALESCE(h.team_size,4) ELSE 1 END
      FROM hunt_special_awards s JOIN hunts h ON h.id=s.hunt_id
      WHERE s.prize_id=$1 AND s.id IS DISTINCT FROM $2::uuid AND h.status <> 'cancelled'
        AND NOT EXISTS (SELECT 1 FROM hunt_results x WHERE x.hunt_id=h.id)
    UNION ALL
    SELECT a.units_total FROM hunt_prize_awards a WHERE a.prize_id=$1 AND a.status='awarded'
  ) u`;

/** Scheduled close: actual start (or the scheduled start) plus the Hunt duration. Null without a duration. */
export const closesAtSql = (alias = 'h') => `CASE WHEN ${alias}.duration_minutes IS NULL THEN NULL ELSE
  COALESCE(${alias}.started_at, CASE WHEN ${alias}.start_date IS NOT NULL AND ${alias}.start_time IS NOT NULL
    THEN (${alias}.start_date + ${alias}.start_time) AT TIME ZONE COALESCE(${alias}.timezone, 'UTC') END)
  + make_interval(mins => ${alias}.duration_minutes) END`;
