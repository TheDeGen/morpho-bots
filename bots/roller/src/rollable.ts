import type { Address } from 'viem';

import { MathLib } from '@morpho-org/blue-sdk';
import { mulDivDown } from '@repo/utils';
import { isAddressEqual } from 'viem';

import type { OptedIn, RollingConfig } from './discovery/configs';
import type { LensOut } from './positions';
import type { RollerSettings } from './settings';

import { configKey } from './discovery/configs';

export type SkipReason =
  | 'unread'
  | 'outside_lead'
  | 'no_debt'
  | 'below_floor'
  | 'config_disabled'
  | 'window_closed'
  | 'unauthorized'
  | 'no_collateral'
  | 'multi_collateral'
  | 'collateral_mismatch'
  | 'loan_mismatch'
  | 'locked'
  | 'blue_illiquid';

export type ConfigReading = Readonly<{ optedIn: OptedIn; out: LensOut }>;

/** How long before maturity the bot rolls, in seconds, and the smallest debt it rolls per loan token. */
export type RollPolicy = Readonly<{ lead: bigint; minDebts: RollerSettings['minDebts'] }>;

type RollDecision =
  | Readonly<{ rollable: true; optedIn: OptedIn; out: LensOut; incentive: bigint }>
  | Readonly<{ rollable: false; reason: SkipReason }>;

const popcount = (bitmap: bigint) => bitmap.toString(2).replaceAll('0', '').length;

/** The contract's incentive at `timestamp`, rounded down as `roll` rounds it. */
const incentiveOf = (config: RollingConfig, timestamp: bigint) =>
  config.incentiveAtStart +
  mulDivDown(
    config.incentiveAtEnd - config.incentiveAtStart,
    timestamp - config.start,
    config.end - config.start,
  );

/**
 * What `roll` borrows on Blue for the whole debt at `incentive`: the debt and the caller's incentive
 * assets, rounded down as the contract rounds them.
 */
export const blueBorrow = ({ out }: ConfigReading, incentive: bigint) =>
  out.debt + mulDivDown(out.debt, incentive, MathLib.WAD);

const tokensMatch = ({ out }: ConfigReading, side: 'collateral' | 'loan') => {
  if (side === 'loan') return isAddressEqual(out.blueMarketParams.loanToken, out.market.loanToken);
  const index = out.collateralBitmap.toString(2).length - 1;
  const activated = out.market.collateralParams[index];
  return (
    activated !== undefined && isAddressEqual(out.blueMarketParams.collateralToken, activated.token)
  );
};

const incentiveAt = ({ optedIn }: ConfigReading, timestamp: bigint) =>
  incentiveOf(optedIn.config, timestamp);

const keyOf = ({ optedIn }: ConfigReading) =>
  configKey(optedIn.deployment, optedIn.user, optedIn.configId);

const positionOf = ({ user, config }: OptedIn) =>
  `${config.midnightId.toLowerCase()}:${user.toLowerCase()}`;

const keyOfOptedIn = (optedIn: OptedIn) =>
  configKey(optedIn.deployment, optedIn.user, optedIn.configId);

/**
 * One config per deployment, position and Blue Market `(deployment, midnightId, user, blueId)`, before
 * anything reads the chain: of those whose window covers `seconds`, the lowest incentive then, ties by
 * {@link configKey}. Caps every read at one item per configured deployment and Blue Market however
 * many configs a borrower, or a spammer, enables. {@link decideRollable} falls back past a deployment
 * or Blue Market the lens reads as unauthorized, disabled or illiquid, but not past one whose health
 * check reverts inside `roll`.
 */
export const oneConfigPerPosition = (configs: readonly OptedIn[], seconds: bigint): OptedIn[] => {
  const chosen = new Map<string, Readonly<{ optedIn: OptedIn; incentive: bigint; key: string }>>();
  for (const optedIn of configs) {
    const { config } = optedIn;
    if (seconds < config.start || seconds > config.end) continue;
    const slot = `${optedIn.deployment.toLowerCase()}:${positionOf(optedIn)}:${config.blueId.toLowerCase()}`;
    const candidate = {
      optedIn,
      incentive: incentiveOf(config, seconds),
      key: keyOfOptedIn(optedIn),
    };
    const current = chosen.get(slot);
    const better =
      current === undefined ||
      candidate.incentive < current.incentive ||
      (candidate.incentive === current.incentive && candidate.key < current.key);
    if (better) chosen.set(slot, candidate);
  }
  return [...chosen.values()].map(({ optedIn }) => optedIn);
};

/**
 * One config per position `(midnightId, user)`, the first by {@link configKey}, whatever its window:
 * a report counts every position with an enabled config, at one read item each.
 */
export const anyConfigPerPosition = (configs: readonly OptedIn[]): OptedIn[] => {
  const chosen = new Map<string, OptedIn>();
  for (const optedIn of configs) {
    const current = chosen.get(positionOf(optedIn));
    if (current === undefined || keyOfOptedIn(optedIn) < keyOfOptedIn(current))
      chosen.set(positionOf(optedIn), optedIn);
  }
  return [...chosen.values()];
};

/** The most a config pays its caller, at whichever end of its window its incentive peaks. */
export const highestIncentive = ({ incentiveAtStart, incentiveAtEnd }: RollingConfig) =>
  incentiveAtStart > incentiveAtEnd ? incentiveAtStart : incentiveAtEnd;

/**
 * `out` read at `at`, as the positions level keeps it beside that time, so it changes, and is
 * journaled again, only when a decision on it does: its `blockTimestamp` zeroed, as the read's basis
 * carries the time, and Blue's liquidity cut to what {@link decideRollable} tells apart at `at`, the
 * most the roll could borrow when Blue can lend the roll then, and nothing when it cannot.
 */
export const steadyReading = (optedIn: OptedIn, read: LensOut, at: bigint): LensOut => {
  const out = { ...read, blockTimestamp: 0n };
  const lends = out.blueLiquidity >= blueBorrow({ optedIn, out }, incentiveOf(optedIn.config, at));
  const most = blueBorrow({ optedIn, out }, highestIncentive(optedIn.config));
  return { ...out, blueLiquidity: lends ? most : 0n };
};

/** Whether `left` pays more than `right` at its {@link highestIncentive}, ties by {@link configKey}. */
const isDearer = (left: OptedIn, right: OptedIn) => {
  const [leftIncentive, rightIncentive] = [
    highestIncentive(left.config),
    highestIncentive(right.config),
  ];
  return (
    leftIncentive > rightIncentive ||
    (leftIncentive === rightIncentive && keyOfOptedIn(left) < keyOfOptedIn(right))
  );
};

/**
 * One config per deployment, position and Blue Market `(deployment, midnightId, user, blueId)` whose
 * window overlaps the rolling window `[from, to)`: each route a roll could take, at one read item per
 * configured deployment and Blue Market. It keeps the dearest, as a roll may go through any config
 * open when it runs, so pricing a route at its config never understates what the roll borrows.
 */
export const routesPerPosition = (configs: readonly OptedIn[], from: bigint, to: bigint) => {
  const chosen = new Map<string, OptedIn>();
  for (const optedIn of configs) {
    const { config } = optedIn;
    if (config.start >= to || config.end < from) continue;
    const slot = `${optedIn.deployment.toLowerCase()}:${positionOf(optedIn)}:${config.blueId.toLowerCase()}`;
    const current = chosen.get(slot);
    if (current === undefined || isDearer(optedIn, current)) chosen.set(slot, optedIn);
  }
  return [...chosen.values()];
};

/**
 * Whether a roll could take `reading`'s route: its config enabled and the deployment authorized, into
 * a Blue Market that takes the position's one activated collateral and lends its loan token.
 */
export const isUsableRoute = (reading: ConfigReading) =>
  reading.out.valid &&
  reading.out.isConfig &&
  reading.out.midnightAuthorized &&
  reading.out.blueAuthorized &&
  popcount(reading.out.collateralBitmap) === 1 &&
  tokensMatch(reading, 'collateral') &&
  tokensMatch(reading, 'loan');

const skip = (reason: SkipReason): RollDecision => ({ rollable: false, reason });

/** The smallest debt rolled in `loanToken`, or `undefined` for one no configured Blue Market lends. */
export const minDebtOf = (minDebts: RollPolicy['minDebts'], loanToken: Address) =>
  minDebts.find((entry) => isAddressEqual(entry.loanToken, loanToken))?.assets;

/**
 * Whether one Midnight position `(midnightId, user)` is rollable at `timestamp`, from the policy's
 * lead before its maturity until it and with debt at its floor or above, given every opted-in config
 * of it and their readings from one lens read. Of the configs whose Blue Market can lend the debt and
 * its incentive, picks the lowest current incentive.
 */
export const decideRollable = (
  readings: readonly ConfigReading[],
  timestamp: bigint,
  policy: RollPolicy,
): RollDecision => {
  const read = readings.filter(({ out }) => out.valid);
  const position = read[0]?.out;
  if (position === undefined) return skip('unread');

  const { maturity } = position.market;
  if (timestamp < maturity - policy.lead || timestamp >= maturity) return skip('outside_lead');
  if (position.debt === 0n) return skip('no_debt');
  const minDebt = minDebtOf(policy.minDebts, position.market.loanToken);
  if (minDebt === undefined) return skip('loan_mismatch');
  if (position.debt < minDebt) return skip('below_floor');

  const enabled = read.filter(({ out }) => out.isConfig);
  if (enabled.length === 0) return skip('config_disabled');
  const open = enabled.filter(
    ({ optedIn: { config } }) => config.start <= timestamp && timestamp <= config.end,
  );
  if (open.length === 0) return skip('window_closed');
  const authorized = open.filter(({ out }) => out.midnightAuthorized && out.blueAuthorized);
  if (authorized.length === 0) return skip('unauthorized');

  const activated = popcount(position.collateralBitmap);
  if (activated === 0) return skip('no_collateral');
  if (activated > 1) return skip('multi_collateral');
  const sameCollateral = authorized.filter((reading) => tokensMatch(reading, 'collateral'));
  if (sameCollateral.length === 0) return skip('collateral_mismatch');
  const sameTokens = sameCollateral.filter((reading) => tokensMatch(reading, 'loan'));
  if (sameTokens.length === 0) return skip('loan_mismatch');

  if (position.locked) return skip('locked');
  const [best] = sameTokens
    .map((reading) => ({ reading, incentive: incentiveAt(reading, timestamp) }))
    .filter(({ reading, incentive }) => reading.out.blueLiquidity >= blueBorrow(reading, incentive))
    .toSorted((left, right) =>
      left.incentive !== right.incentive
        ? left.incentive < right.incentive
          ? -1
          : 1
        : keyOf(left.reading) < keyOf(right.reading)
          ? -1
          : 1,
    );
  if (best === undefined) return skip('blue_illiquid');
  return {
    rollable: true,
    optedIn: best.reading.optedIn,
    out: best.reading.out,
    incentive: best.incentive,
  };
};
