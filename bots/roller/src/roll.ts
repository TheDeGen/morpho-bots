import type { Data } from '@repo/engine';
import type { Address, Hex } from 'viem';

import { BlueFallbackRollingAbi } from '@repo/contracts';
import { task } from '@repo/controller';
import { lensKey } from '@repo/utils';
import { encodeFunctionData } from 'viem';

import type { OptedIn, RollingConfig } from './discovery/configs';
import type { LensOut } from './positions';
import type { ConfigReading, RollPolicy } from './rollable';

import { configKey } from './discovery/configs';
import { decideRollable } from './rollable';

/** Every opted-in config of one Midnight position `(midnightId, user)`, read at one block. */
export type PositionReading = Readonly<{
  midnightId: Hex;
  user: Address;
  readings: readonly ConfigReading[];
}>;

/**
 * What a roll of one position rests on: the deployment, the exact config and markets the call
 * encodes, and the debt it rolls. It holds nothing that moves by the block, such as Blue's liquidity
 * or the incentive, so it changes only when the roll would.
 */
export type RollPlan = Readonly<{
  deployment: Address;
  user: Address;
  config: RollingConfig;
  market: LensOut['market'];
  blueMarketParams: LensOut['blueMarketParams'];
  debt: bigint;
}>;

/** The join key of a Midnight position, as every log and node of this bot names it. */
export const positionKey = (midnightId: Hex, user: Address) => lensKey(midnightId, user);

/**
 * Groups each opted-in config's lens reading by its Midnight position. A position with any config the
 * lens did not read is `failed`, never a partial reading.
 */
export const groupPositions = (scope: readonly OptedIn[], read: ReadonlyMap<string, LensOut>) => {
  const entries: Record<string, PositionReading> = {};
  const failed = new Set<string>();
  for (const { deployment, user, configId, config } of scope) {
    const key = positionKey(config.midnightId, user);
    const out = read.get(configKey(deployment, user, configId));
    if (out === undefined) {
      failed.add(key);
      continue;
    }
    const reading: ConfigReading = { optedIn: { deployment, user, configId, config }, out };
    const current = entries[key];
    entries[key] = current
      ? { ...current, readings: [...current.readings, reading] }
      : { midnightId: config.midnightId, user, readings: [reading] };
  }
  for (const key of failed) delete entries[key];
  return { entries, failed: [...failed] };
};

/** The chain time of the block a positions read was pinned to, as its write's basis carries it. */
const readTimeOf = (basis: Data) => {
  if (typeof basis !== 'object' || basis === null || Array.isArray(basis)) return undefined;
  const { timestamp } = basis as Readonly<Record<string, Data | undefined>>;
  return typeof timestamp === 'bigint' ? timestamp : undefined;
};

/**
 * {@link decideRollable} at the time of the block `position` was read at, from the read's `basis`; a
 * basis naming none reads as unread.
 */
export const decide = (position: PositionReading, basis: Data, policy: RollPolicy) => {
  const at = readTimeOf(basis);
  return at === undefined
    ? ({ rollable: false, reason: 'unread' } as const)
    : decideRollable(position.readings, at, policy);
};

/** The roll `position` wants now, or `undefined` when {@link decideRollable} skips it. */
export const rollPlanOf = (
  position: PositionReading,
  basis: Data,
  policy: RollPolicy,
): RollPlan | undefined => {
  const decision = decide(position, basis, policy);
  if (!decision.rollable) return undefined;
  const { optedIn, out } = decision;
  return {
    deployment: optedIn.deployment,
    user: optedIn.user,
    config: optedIn.config,
    market: out.market,
    blueMarketParams: out.blueMarketParams,
    debt: out.debt,
  };
};

/** A rollable position wants one roll at a time, the largest debt first. */
export const rollTask = ({ debt }: Readonly<{ debt: bigint }>, key: string) =>
  task('roll', { priority: debt, conflicts: { writes: [`position:${key}`] } });

/** `roll(...)` for the whole of `plan.debt`, which `minRollableAssets` may require. */
export const encodeRoll = (plan: RollPlan): Hex =>
  encodeFunctionData({
    abi: BlueFallbackRollingAbi,
    functionName: 'roll',
    args: [
      plan.market,
      plan.blueMarketParams,
      plan.user,
      plan.config.start,
      plan.config.end,
      plan.config.incentiveAtStart,
      plan.config.incentiveAtEnd,
      plan.config.minRollableAssets,
      plan.debt,
    ],
  });

/** A chain timestamp in seconds as the kernel's clock reads it, in milliseconds. */
export const chainMs = (seconds: bigint) => Number(seconds) * 1_000;
