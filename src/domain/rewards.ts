import { logisticsMethods, prizeDistributions } from './prizes.js';

export const rewardProviders = [
  { key: 'organizer', label: 'Organizer' },
  { key: 'tedix_inventory', label: 'Tedix inventory' },
  { key: 'inventory', label: 'Prize inventory' },
] as const;

export const rewardKinds = [
  { key: 'physical', label: 'Physical' },
  { key: 'virtual', label: 'Virtual' },
] as const;

export const virtualRewardCategories = [
  { key: 'achievement', label: 'Achievement' },
  { key: 'digital_certificate', label: 'Digital certificate' },
  { key: 'profile_badge', label: 'Profile badge' },
  { key: 'hunt_passport_collectible', label: 'Hunt Passport collectible' },
  { key: 'partner_digital_benefit', label: 'Partner digital benefit' },
] as const;

export type RewardProvider = typeof rewardProviders[number]['key'];
export type RewardKind = typeof rewardKinds[number]['key'];
export type VirtualRewardCategory = typeof virtualRewardCategories[number]['key'];

/** Static reward metadata; Special Award definitions are Admin-managed rows (special_award_types) added by the route. */
export const rewardOptions = {
  providers: rewardProviders,
  kinds: rewardKinds,
  virtualCategories: virtualRewardCategories,
  distributions: prizeDistributions,
  logisticsMethods,
};

export const isRewardProvider = (value: unknown): value is RewardProvider =>
  rewardProviders.some(({ key }) => key === value);
export const isRewardKind = (value: unknown): value is RewardKind =>
  rewardKinds.some(({ key }) => key === value);
export const isVirtualRewardCategory = (value: unknown): value is VirtualRewardCategory =>
  virtualRewardCategories.some(({ key }) => key === value);
