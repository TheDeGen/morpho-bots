import type { Keyed, KeyedWrite } from '@repo/engine';
import type { KernelHead } from '@repo/kernel';
import type { Logger } from '@repo/kit';
import type { Address, Client, Hex } from 'viem';

import { MidnightAbi } from '@repo/contracts';
import { blockTagAt } from '@repo/kit';
import { tryCatch } from '@repo/utils';
import { BaseError, ContractFunctionRevertedError } from 'viem';
import { multicall } from 'viem/actions';

import type { OptedIn, readConfigs } from './discovery/configs';
import type { LensOut, readPositions } from './positions';
import type { PositionReading } from './roll';

import { configKey } from './discovery/configs';
import { ReportConfigsError } from './errors';
import { failureCode } from './failure';
import { CATCH_UP_SECONDS } from './maturity-reports';
import { groupPositions } from './roll';
import { oneConfigPerPosition, steadyReading } from './rollable';

/** How far either side of the lead positions are read, so wall-clock skew never hides its start. */
const READ_SLACK_SECONDS = 5n * 60n;

/**
 * One Midnight Market a config was ever enabled for, its maturity and the configs enabled for it now,
 * all read at one head.
 */
export type MarketEntry = Readonly<{
  midnightId: Hex;
  maturity: bigint;
  configs: readonly OptedIn[];
}>;

type LensInput = Parameters<typeof readPositions>[1][number];

export type ConfigsDeps = Readonly<{
  scan: (head: KernelHead) => ReturnType<typeof readConfigs>;
  maturities: (midnightIds: readonly Hex[], head: KernelHead) => Promise<ReadonlyMap<Hex, bigint>>;
  /** The Midnight Markets the Morpho API lists, lowercased; throws once no listing is fresh. */
  listed: (now: number) => Promise<ReadonlySet<Hex>>;
  logger: Logger;
}>;

export type PositionsDeps = Readonly<{
  /** How long before maturity rolling starts, in seconds. */
  lead: bigint;
  readLens: (inputs: readonly LensInput[], head: KernelHead) => Promise<Map<string, LensOut>>;
  /** The chain timestamp of `head`, in seconds: configs are chosen by the chain's clock, not the host's. */
  headTime: (head: KernelHead) => Promise<bigint>;
  onHead?: (head: KernelHead) => void;
  logger: Logger;
}>;

const isMarketNotCreated = (error: Error) => {
  const reverted =
    error instanceof BaseError
      ? error.walk((cause) => cause instanceof ContractFunctionRevertedError)
      : null;
  return (
    reverted instanceof ContractFunctionRevertedError &&
    reverted.data?.errorName === 'MarketNotCreated'
  );
};

/**
 * Each Midnight Market's maturity at `head`, leaving out only those Midnight has not created. Any
 * other failure, a transport error included, throws, so the configs read fails rather than drops.
 */
export const readMaturities =
  (client: Client, midnight: Address) => async (midnightIds: readonly Hex[], head: KernelHead) => {
    const results = await multicall(client, {
      contracts: midnightIds.map((id) => ({
        address: midnight,
        abi: MidnightAbi,
        functionName: 'toMarket' as const,
        args: [id] as const,
      })),
      allowFailure: true,
      blockTag: blockTagAt(head.hash as Hex),
    });
    if (results.length !== midnightIds.length)
      throw new ReportConfigsError('Midnight maturity result count differs from the request');
    const maturities = new Map<Hex, bigint>();
    for (const [index, id] of midnightIds.entries()) {
      const result = results[index];
      if (!result) throw new ReportConfigsError('Midnight maturity result is missing');
      if (result.status === 'success') maturities.set(id, result.result.maturity);
      else if (!isMarketNotCreated(result.error)) throw result.error;
    }
    return maturities;
  };

/**
 * Each market a config names that the Morpho API lists, Midnight created, and whose maturity is no
 * more than {@link CATCH_UP_SECONDS} past, so its reports can still run. Listing keeps a permissionless
 * market out of every later read. Complete or failed, as {@link readConfigs} is: a failed scan,
 * listing or maturity read writes `failed`, never a partial set.
 */
export const readConfigsAt =
  (deps: ConfigsDeps) =>
  async (head: KernelHead, now: () => number): Promise<KeyedWrite<MarketEntry>> => {
    const scan = await tryCatch(deps.scan(head));
    if (scan.error) {
      deps.logger.warn('configs.read_failed', { reason: 'scan', code: failureCode(scan.error) });
      return { coverage: 'failed', reason: 'scan' };
    }
    if (scan.data.coverage === 'failed') {
      const { reason, error } = scan.data;
      deps.logger.warn('configs.read_failed', {
        reason,
        ...(error && { code: failureCode(error) }),
      });
      return { coverage: 'failed', reason };
    }
    const listed = await tryCatch(deps.listed(now()));
    if (listed.error) {
      deps.logger.warn('configs.read_failed', {
        reason: 'listing',
        code: failureCode(listed.error),
      });
      return { coverage: 'failed', reason: 'listing' };
    }
    const { configs, basis } = scan.data;
    const markets = scan.data.markets.filter((midnightId) => listed.data.has(midnightId));
    const maturities = await tryCatch(deps.maturities(markets, head));
    if (maturities.error) {
      deps.logger.warn('configs.read_failed', {
        reason: 'markets',
        code: failureCode(maturities.error),
      });
      return { coverage: 'failed', reason: 'markets' };
    }
    const seconds = BigInt(Math.floor(now() / 1_000));
    const entries = Object.fromEntries(
      markets.flatMap((midnightId) => {
        const maturity = maturities.data.get(midnightId);
        if (maturity === undefined || seconds > maturity + CATCH_UP_SECONDS) return [];
        const enabled = configs.filter(
          ({ config }) => config.midnightId.toLowerCase() === midnightId,
        );
        return [[midnightId, { midnightId, maturity, configs: enabled }]];
      }),
    );
    deps.logger.info('configs.read', {
      block: basis.block,
      configs: Object.values(entries).reduce(
        (count, { configs: enabled }) => count + enabled.length,
        0,
      ),
      events: scan.data.events,
      unlisted: scan.data.markets.length - markets.length,
      markets: Object.keys(entries).length,
    });
    for (const { midnightId, maturity, configs: enabled } of Object.values(entries)) {
      deps.logger.info('configs.market', {
        block: basis.block,
        midnightId,
        maturity,
        users: new Set(enabled.map(({ user }) => user.toLowerCase())).size,
        configs: enabled.length,
      });
    }
    return {
      coverage: 'complete',
      entries,
      basis,
      ...(Object.keys(entries).length === 0 && { empty: true as const }),
    };
  };

const inReadWindow = (maturity: bigint, seconds: bigint, lead: bigint) =>
  seconds >= maturity - lead - READ_SLACK_SECONDS && seconds < maturity + READ_SLACK_SECONDS;

/**
 * The configs level as of `at`: the market records still unexpired, whether it still vouches for its
 * whole scope, and the earliest expiry among what it vouches for. An expired record reads as unread.
 */
const configsAt = (configs: Keyed<MarketEntry>, at: number) => {
  const live = (expiry: number | undefined) => expiry === undefined || expiry > at;
  const records = Object.values(configs.keys);
  const known = records.flatMap((record) =>
    record.status === 'present' && live(record.expiry) ? [record] : [],
  );
  const vouched =
    configs.coverage.status === 'complete' &&
    live(configs.absentExpiry) &&
    records.every(
      (record) =>
        (record.status === 'present' || record.status === 'absent') && live(record.expiry),
    );
  return { known, vouched };
};

const earliest = (expiries: readonly (number | undefined)[]) => {
  const defined = expiries.filter((expiry) => expiry !== undefined);
  return defined.length === 0 ? undefined : Math.min(...defined);
};

/**
 * Every opted-in position whose market is within its lead, read in one lens call pinned to `head`, as
 * {@link steadyReading} keeps it, with the head's chain time in the write's basis; a lens row read at
 * another time fails the read. A
 * scope the configs source has not read, or whose records have all expired, writes `unknown`; one it
 * no longer vouches for in full, or a position the lens did not read, writes `carried`, so only a
 * complete, unexpired scope reads a position absent. A write expires no later than the config records
 * it rests on.
 */
export const readPositionsAt =
  (deps: PositionsDeps) =>
  async (
    head: KernelHead,
    now: () => number,
    samples: Readonly<{ configs: () => Keyed<MarketEntry> }>,
  ): Promise<KeyedWrite<PositionReading>> => {
    deps.onHead?.(head);
    const configs = samples.configs();
    const at = now();
    const { known, vouched } = configsAt(configs, at);
    if (!vouched && known.length === 0) return { coverage: 'unknown', reason: 'configs_unread' };
    const seconds = BigInt(Math.floor(at / 1_000));
    const inWindow = known.filter(({ value }) => inReadWindow(value.maturity, seconds, deps.lead));
    const candidates = inWindow.flatMap(({ value }) => value.configs);
    const expiry = earliest([
      ...inWindow.map((record) => record.expiry),
      ...(vouched ? [configs.absentExpiry] : []),
    ]);
    const basis = { block: head.number, blockHash: head.hash };
    const bounded = expiry === undefined ? {} : { expiry };
    const headTime = candidates.length === 0 ? undefined : await tryCatch(deps.headTime(head));
    if (headTime?.error) {
      deps.logger.warn('positions.read_failed', { code: failureCode(headTime.error) });
      return { coverage: 'failed', reason: 'head_time' };
    }
    const scope = headTime ? oneConfigPerPosition(candidates, headTime.data) : [];
    if (!headTime || scope.length === 0)
      return vouched
        ? { coverage: 'complete', entries: {}, basis, empty: true, ...bounded }
        : { coverage: 'carried', entries: {}, basis, ...bounded };
    const readBasis = { ...basis, timestamp: headTime.data };
    const read = await tryCatch(
      deps.readLens(
        scope.map(({ deployment, user, config }) => ({ deployment, user, config })),
        head,
      ),
    );
    if (read.error) {
      deps.logger.warn('positions.read_failed', { code: failureCode(read.error) });
      return { coverage: 'failed', reason: 'lens' };
    }
    if ([...read.data.values()].some((out) => out.valid && out.blockTimestamp !== headTime.data)) {
      deps.logger.warn('positions.read_failed', { code: 'head_time_mismatch' });
      return { coverage: 'failed', reason: 'head_time' };
    }
    const steady = new Map(
      scope.flatMap((optedIn) => {
        const key = configKey(optedIn.deployment, optedIn.user, optedIn.configId);
        const out = read.data.get(key);
        return out ? [[key, steadyReading(optedIn, out, headTime.data)] as const] : [];
      }),
    );
    const { entries, failed } = groupPositions(scope, steady);
    return vouched && failed.length === 0
      ? {
          coverage: 'complete',
          entries,
          basis: readBasis,
          ...bounded,
          ...(Object.keys(entries).length === 0 && { empty: true as const }),
        }
      : { coverage: 'carried', entries, failed, basis: readBasis, ...bounded };
  };
