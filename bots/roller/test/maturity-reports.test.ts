import type { Keyed, KeyedWrite } from '@repo/engine';
import type { Logger } from '@repo/kit';
import type { Address, Hex } from 'viem';

import { createGraph, createRunner, keyedLevel } from '@repo/engine';
import { until } from '@repo/engine/testing';
import { LEAK_URL, poisoned, recordLogs, SECRET } from '@repo/kit/testing';
import { setTimeout as sleep } from 'node:timers/promises';
import { getAddress, HttpRequestError, pad, toHex } from 'viem';
import { describe, expect, it } from 'vitest';

import type { MarketTransaction } from '../src/discovery/morpho-api';
import type {
  CapacityRequest,
  ReportBlock,
  ReportDeps,
  ReportRequest,
} from '../src/maturity-reports';
import type { MarketEntry } from '../src/sources';

import { configKey } from '../src/discovery/configs';
import { MorphoApiError, ReportConfigsError } from '../src/errors';
import {
  CATCH_UP_SECONDS,
  declareReports,
  flagsReport,
  marketsOf,
  pointOf,
  reportLeads,
  reportsDue,
  runCapacity,
  runReport,
} from '../src/maturity-reports';
import {
  HOUR,
  lensOut,
  MATURITY,
  midnightMarket,
  MIDNIGHT_ID,
  optedIn,
  rollingConfig,
  SCHEDULE,
  USDC,
  BLUE_ID,
  CBBTC,
} from './fixtures';

const US = getAddress('0x4444444444444444444444444444444444444444');
const KEEPER = getAddress('0x0Fe1a85Ac61005F9700371b914d2CFEAa7bE54E6');
const SIGNAL = new AbortController().signal;
const LEADS = reportLeads(SCHEDULE);
/** A six-hour schedule: roll from 6h before maturity, warn at 7h, page at 2h. */
const PLANNED = reportLeads({ leadSeconds: 21_600, warnSeconds: 25_200, pageSeconds: 7_200 });

const userAt = (index: number) => getAddress(`0x${(0x100 + index).toString(16).padStart(40, '0')}`);

const configsOf = (users: readonly Address[]): Keyed<MarketEntry> => ({
  coverage: { status: 'complete' },
  keys: {
    [MIDNIGHT_ID]: {
      status: 'present',
      value: {
        midnightId: MIDNIGHT_ID,
        maturity: MATURITY,
        configs: users.map((user) => optedIn(user)),
      },
      digest: MIDNIGHT_ID,
      basis: 0,
    },
  },
});

const quiet: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/**
 * Deps over a chain whose block `n` is at `n` seconds, with `debts` read at every block and the
 * configs of `optedInAt(n)` enabled at block `n`.
 */
const depsOf = (
  parameters: Readonly<{
    head: bigint;
    finalized?: number;
    optedInAt: (block: number) => readonly Address[];
    debts: Readonly<Record<Address, bigint>>;
    unreadable?: readonly Address[];
    transactions?: readonly MarketTransaction[];
    leads?: typeof LEADS;
    minDebt?: bigint;
    liquidityOf?: (blueId: Hex) => bigint;
  }>,
): ReportDeps & { asked: { blockBefore: bigint[]; configsAt: number[]; lensAt: Hex[] } } => {
  const asked = { blockBefore: [] as bigint[], configsAt: [] as number[], lensAt: [] as Hex[] };
  const blockOf = (number: bigint): ReportBlock => ({
    number: Number(number),
    hash: `0x${number.toString(16)}`,
    timestamp: number,
  });
  return {
    asked,
    blockBefore: async (seconds) => {
      asked.blockBefore.push(seconds);
      return parameters.head < seconds ? undefined : blockOf(seconds - 1n);
    },
    finalized: async () => parameters.finalized ?? Number(parameters.head),
    configsAt: async (block) => {
      asked.configsAt.push(block.number);
      return parameters.optedInAt(block.number).map((user) => optedIn(user));
    },
    readLens: async (inputs, hash) => {
      asked.lensAt.push(hash);
      return new Map(
        inputs.map(({ deployment, user, configId, config }) => [
          configKey(deployment, user, configId),
          parameters.unreadable?.includes(user)
            ? lensOut(config, { valid: false, isConfig: false, debt: 0n, blockTimestamp: 0n })
            : lensOut(config, {
                debt: parameters.debts[user] ?? 0n,
                blockTimestamp: BigInt(hash),
                ...(parameters.liquidityOf && {
                  blueLiquidity: parameters.liquidityOf(config.blueId),
                }),
              }),
        ]),
      );
    },
    rolls: async () => (parameters.transactions ?? []).filter(({ type }) => type === 'roll'),
    account: US,
    leads: parameters.leads ?? LEADS,
    minDebts: [{ loanToken: USDC, assets: parameters.minDebt ?? 0n }],
    logger: quiet,
  };
};

const requestOf = (kind: ReportRequest['kind']): ReportRequest => ({
  id: `${kind}:${MIDNIGHT_ID}:${MATURITY}`,
  kind,
  midnightId: MIDNIGHT_ID,
  maturity: MATURITY,
});

const always =
  (...users: Address[]) =>
  () =>
    users;

describe('reportsDue', () => {
  const markets = marketsOf(configsOf([userAt(1), userAt(2)]));

  it('schedules every market the configs source holds, with or without configs enabled now', () => {
    expect(markets).toStrictEqual([{ midnightId: MIDNIGHT_ID, maturity: MATURITY }]);
    expect(marketsOf(configsOf([]))).toStrictEqual(markets);
  });

  const dueAt = (seconds: bigint, leads = LEADS) =>
    reportsDue({ markets, seconds, held: new Set(), leads }).map(({ kind }) => kind);

  it('runs each report at its point: 5h and 60m before maturity, and at it', () => {
    expect(dueAt(MATURITY - 5n * HOUR - 1n)).toStrictEqual([]);
    expect(dueAt(MATURITY - 5n * HOUR)).toStrictEqual(['warn']);
    expect(dueAt(MATURITY - HOUR)).toStrictEqual(['warn', 'engaged']);
    expect(dueAt(MATURITY)).toStrictEqual(['warn', 'engaged', 'residual', 'page', 'summary']);
    expect(pointOf('warn', MATURITY, LEADS)).toBe(MATURITY - 5n * HOUR);
  });

  it('follows the schedule: warn at 7h, engaged at 6h and the page at 2h before maturity', () => {
    expect(dueAt(MATURITY - 7n * HOUR - 1n, PLANNED)).toStrictEqual([]);
    expect(dueAt(MATURITY - 7n * HOUR, PLANNED)).toStrictEqual(['warn']);
    expect(dueAt(MATURITY - 6n * HOUR, PLANNED)).toStrictEqual(['warn', 'engaged']);
    expect(dueAt(MATURITY - 2n * HOUR - 1n, PLANNED)).toStrictEqual(['warn', 'engaged']);
    expect(dueAt(MATURITY - 2n * HOUR, PLANNED)).toStrictEqual(['warn', 'engaged', 'page']);
  });

  it('catches up on a start every report whose point fell in the last 24 hours, and no older one', () => {
    expect(dueAt(MATURITY + CATCH_UP_SECONDS - 1n)).toStrictEqual(['residual', 'page', 'summary']);
    expect(dueAt(MATURITY - 5n * HOUR + CATCH_UP_SECONDS)).toStrictEqual([
      'engaged',
      'residual',
      'page',
      'summary',
    ]);
    expect(dueAt(MATURITY + CATCH_UP_SECONDS)).toStrictEqual([]);
  });

  it('holds a report that ran or is running', () => {
    const held = new Set([`warn:${MIDNIGHT_ID}:${MATURITY}`]);
    expect(
      reportsDue({ markets, seconds: MATURITY - HOUR, held, leads: LEADS }).map(({ kind }) => kind),
    ).toStrictEqual(['engaged']);
  });
});

const reportOf = async (...parameters: Parameters<typeof runReport>) => {
  const run = await runReport(...parameters);
  return run.done ? run.report : 'waiting';
};

const flaggedReportOf = async (...parameters: Parameters<typeof runReport>) => {
  const report = await reportOf(...parameters);
  return typeof report === 'object' ? { ...report, flagged: flagsReport(report) } : report;
};

describe('runReport', () => {
  it('warns at its point with the positions still holding debt, read at the last block by then', async () => {
    const deps = depsOf({
      head: MATURITY,
      optedInAt: always(userAt(1), userAt(2)),
      debts: { [userAt(1)]: 5n },
    });
    expect(await reportOf(requestOf('warn'), deps, SIGNAL)).toMatchObject({
      kind: 'warn',
      optedIn: 2,
      withDebt: 1,
      debt: 5n,
    });
    expect(deps.asked.blockBefore).toStrictEqual([MATURITY - 5n * HOUR + 1n]);
  });

  it('counts a position the lens could not read as unread, never as absent', async () => {
    const deps = depsOf({
      head: MATURITY,
      optedInAt: always(userAt(1), userAt(2)),
      debts: { [userAt(1)]: 5n },
      unreadable: [userAt(2)],
    });
    expect(await reportOf(requestOf('warn'), deps, SIGNAL)).toMatchObject({
      optedIn: 1,
      withDebt: 1,
      unread: 1,
    });
  });

  it('waits for the chain to reach its point, and reports the same when run again', async () => {
    const early = depsOf({
      head: MATURITY - 5n * HOUR - 10n,
      optedInAt: always(userAt(1)),
      debts: {},
    });
    expect(await runReport(requestOf('warn'), early, SIGNAL)).toStrictEqual({ done: false });
    const late = depsOf({
      head: MATURITY + 100n,
      optedInAt: always(userAt(1)),
      debts: { [userAt(1)]: 5n },
    });
    const first = await reportOf(requestOf('warn'), late, SIGNAL);
    expect(await reportOf(requestOf('warn'), late, SIGNAL)).toStrictEqual(first);
    expect(late.asked.lensAt).toStrictEqual([
      '0x' + (MATURITY - 5n * HOUR).toString(16),
      '0x' + (MATURITY - 5n * HOUR).toString(16),
    ]);
  });

  it('reads the positions opted in as of its own block, whatever was enabled or disabled since', async () => {
    const warnBlock = Number(MATURITY - 5n * HOUR);
    const deps = depsOf({
      head: MATURITY + 100n,
      optedInAt: (block) => (block <= warnBlock ? [userAt(1), userAt(2)] : [userAt(3)]),
      debts: { [userAt(1)]: 5n, [userAt(2)]: 7n, [userAt(3)]: 11n },
    });
    expect(await reportOf(requestOf('warn'), deps, SIGNAL)).toMatchObject({
      optedIn: 2,
      debt: 12n,
      positions: [
        { user: userAt(1), debt: 5n },
        { user: userAt(2), debt: 7n },
      ],
    });
    expect(deps.asked.configsAt).toStrictEqual([warnBlock]);
  });

  it('skips a position report for a market no config was enabled for at its block', async () => {
    const deps = depsOf({ head: MATURITY + 100n, optedInAt: always(), debts: {} });
    expect(await runReport(requestOf('engaged'), deps, SIGNAL)).toStrictEqual({ done: true });
    expect(deps.asked.lensAt).toStrictEqual([]);
  });

  it('reads the residual at the last block before maturity, with each position still holding debt', async () => {
    const deps = depsOf({
      head: MATURITY + 10n,
      optedInAt: always(userAt(1)),
      debts: { [userAt(1)]: 5n },
    });
    expect(await reportOf(requestOf('residual'), deps, SIGNAL)).toMatchObject({
      kind: 'residual',
      block: Number(MATURITY - 1n),
      withDebt: 1,
      positions: [{ user: userAt(1), debt: 5n }],
    });
    expect(deps.asked.blockBefore).toStrictEqual([MATURITY]);
  });

  it('pages at its deadline with each position still holding debt, read at the last block before it', async () => {
    const deps = depsOf({
      head: MATURITY,
      leads: PLANNED,
      optedInAt: always(userAt(1), userAt(2)),
      debts: { [userAt(1)]: 5n },
    });
    expect(await reportOf(requestOf('page'), deps, SIGNAL)).toMatchObject({
      kind: 'page',
      block: Number(MATURITY - 2n * HOUR - 1n),
      optedIn: 2,
      withDebt: 1,
      positions: [{ user: userAt(1), debt: 5n }],
    });
    expect(deps.asked.blockBefore).toStrictEqual([MATURITY - 2n * HOUR]);
  });

  it('pages at maturity from the residual block when its deadline is 0', async () => {
    const deps = depsOf({
      head: MATURITY + 10n,
      optedInAt: always(userAt(1)),
      debts: { [userAt(1)]: 5n },
    });
    expect(await reportOf(requestOf('page'), deps, SIGNAL)).toMatchObject({
      kind: 'page',
      block: Number(MATURITY - 1n),
      withDebt: 1,
    });
    expect(deps.asked.blockBefore).toStrictEqual([MATURITY]);
  });

  it('does not flag the page for a market no config was enabled for at its deadline', async () => {
    const deps = depsOf({ head: MATURITY + 100n, optedInAt: always(), debts: {} });
    expect(await flaggedReportOf(requestOf('page'), deps, SIGNAL)).toMatchObject({
      kind: 'page',
      optedIn: 0,
      flagged: false,
    });
  });

  it('flags the page when a position went unread, with the debt it did read', async () => {
    const deps = depsOf({
      head: MATURITY,
      optedInAt: always(userAt(1), userAt(2)),
      debts: {},
      unreadable: [userAt(2)],
    });
    expect(await flaggedReportOf(requestOf('page'), deps, SIGNAL)).toMatchObject({
      withDebt: 0,
      unread: 1,
      flagged: true,
    });
  });

  it('counts the positions the floor excludes apart from those still with debt', async () => {
    const deps = depsOf({
      head: MATURITY + 10n,
      minDebt: 10n,
      optedInAt: always(userAt(1), userAt(2), userAt(3)),
      debts: { [userAt(1)]: 9n, [userAt(2)]: 10n },
    });
    expect(await reportOf(requestOf('residual'), deps, SIGNAL)).toMatchObject({
      optedIn: 3,
      withDebt: 1,
      debt: 10n,
      belowFloor: 1,
      positions: [{ user: userAt(2), debt: 10n }],
    });
    const excludedOnly = depsOf({
      head: MATURITY + 10n,
      minDebt: 10n,
      optedInAt: always(userAt(1)),
      debts: { [userAt(1)]: 9n },
    });
    expect(await flaggedReportOf(requestOf('page'), excludedOnly, SIGNAL)).toMatchObject({
      withDebt: 0,
      belowFloor: 1,
      flagged: false,
    });
  });

  it('flags the page while a position still holds debt, and not once none does', async () => {
    const pageWith = (debts: Readonly<Record<Address, bigint>>) =>
      flaggedReportOf(
        requestOf('page'),
        depsOf({ head: MATURITY, optedInAt: always(userAt(1)), debts }),
        SIGNAL,
      );
    expect(await pageWith({ [userAt(1)]: 5n })).toMatchObject({ withDebt: 1, flagged: true });
    expect(await pageWith({})).toMatchObject({ withDebt: 0, flagged: false });
  });

  it('summarizes once the residual block is final, counting our rolls and other callers up to maturity', async () => {
    const roll = (account: Address, caller: Address, createdAt = MATURITY - 60n) => ({
      type: 'roll',
      account,
      caller,
      txHash: '0x01' as Hex,
      createdAt: Number(createdAt),
    });
    const parameters = {
      head: MATURITY + 10n,
      optedInAt: always(userAt(1), userAt(2), userAt(3), userAt(4)),
      debts: { [userAt(3)]: 5n },
      transactions: [
        roll(userAt(1), KEEPER),
        roll(userAt(2), US, MATURITY),
        roll(userAt(3), KEEPER, MATURITY + 1n),
        roll(userAt(4), US, MATURITY + 1n),
        { ...roll(userAt(3), KEEPER), type: 'full_liquidation' },
      ],
    };
    const unfinal = depsOf({ ...parameters, finalized: Number(MATURITY) - 5 });
    expect(await runReport(requestOf('summary'), unfinal, SIGNAL)).toStrictEqual({ done: false });
    expect(await reportOf(requestOf('summary'), depsOf(parameters), SIGNAL)).toMatchObject({
      kind: 'summary',
      optedIn: 4,
      withDebt: 1,
      rolledByOtherCallers: 1,
      rolledByUs: 1,
    });
  });

  it('still summarizes the rolls up to maturity when no config is enabled at its block', async () => {
    const deps = depsOf({
      head: MATURITY + 10n,
      optedInAt: always(),
      debts: {},
      transactions: [
        { type: 'roll', account: userAt(1), caller: KEEPER, txHash: '0x01', createdAt: 1 },
        { type: 'roll', account: userAt(2), caller: US, txHash: '0x02', createdAt: 2 },
      ],
    });
    expect(await reportOf(requestOf('summary'), deps, SIGNAL)).toMatchObject({
      optedIn: 0,
      withDebt: 0,
      rolledByOtherCallers: 1,
      rolledByUs: 1,
    });
    expect(deps.asked.lensAt).toStrictEqual([]);
  });

  it('counts a position whose config window opens only after the report point', async () => {
    const deps = depsOf({
      head: MATURITY + 100n,
      optedInAt: always(userAt(1)),
      debts: { [userAt(1)]: 5n },
    });
    const late = optedIn(userAt(1), rollingConfig({ start: MATURITY - HOUR }));
    expect(
      await reportOf(requestOf('warn'), { ...deps, configsAt: async () => [late] }, SIGNAL),
    ).toMatchObject({ optedIn: 1, withDebt: 1, debt: 5n });
  });
});

/**
 * The report graph over `markets` maturing now, every report due, with `deps` over the defaults;
 * `cover` hands it another scope of markets.
 */
const startReports = (
  deps: Partial<ReportDeps> & Pick<ReportDeps, 'logger'>,
  markets: readonly Hex[] = [MIDNIGHT_ID],
  now = () => Number(MATURITY) * 1_000,
) => {
  const g = createGraph('reports');
  const writes = g.occurrences<KeyedWrite<MarketEntry>>('configs.writes');
  declareReports(g, {
    configs: keyedLevel(g, 'configs', writes),
    everyMs: 10,
    deps: { ...depsOf({ head: MATURITY, optedInAt: always(US), debts: {} }), ...deps },
  });
  const runner = createRunner(g.build(), { now });
  const cover = (scope: readonly Hex[]) =>
    runner.push(writes, {
      coverage: 'complete',
      entries: Object.fromEntries(
        scope.map((midnightId) => [
          midnightId,
          { midnightId, maturity: MATURITY, configs: [optedIn(US)] },
        ]),
      ),
      basis: 0,
    });
  cover(markets);
  runner.start();
  return { runner, cover };
};

describe('runCapacity', () => {
  const OTHER_MARKET = pad('0x0b', { size: 32 });
  const SECOND_BLUE = pad('0x0c', { size: 32 });
  const WETH = getAddress('0x4200000000000000000000000000000000000006');
  const capacityAt = (midnightIds: readonly Hex[]): CapacityRequest => ({
    id: `capacity:${MATURITY}`,
    kind: 'capacity',
    maturity: MATURITY,
    midnightIds,
  });
  const checkOf = async (...parameters: Parameters<typeof runCapacity>) => {
    const run = await runCapacity(...parameters);
    return run.done ? run.check : 'waiting';
  };

  it('finds the shortfall once per Blue Market when the markets maturing together need more than it can lend', async () => {
    const deps = depsOf({
      head: MATURITY,
      minDebt: 10n,
      liquidityOf: () => 1_000n,
      optedInAt: always(),
      debts: { [userAt(1)]: 600n, [userAt(2)]: 600n, [userAt(3)]: 9n },
    });
    const configsAt = async () => [
      optedIn(userAt(1)),
      optedIn(userAt(2), rollingConfig({ midnightId: OTHER_MARKET })),
      optedIn(userAt(3)),
    ];
    expect(
      await checkOf(capacityAt([MIDNIGHT_ID, OTHER_MARKET]), { ...deps, configsAt }),
    ).toStrictEqual({
      block: Number(MATURITY - 5n * HOUR),
      unread: 0,
      blues: [
        { blueId: BLUE_ID, positions: 2, demand: 1_200n, liquidity: 1_000n, shortfall: 200n },
      ],
    });
  });

  it('charges a Blue Market at the dearest config a roll there may take during the lead', async () => {
    const deps = depsOf({
      head: MATURITY,
      liquidityOf: () => 1_505n,
      optedInAt: always(),
      debts: { [userAt(1)]: 1_000n, [userAt(2)]: 500n },
    });
    const configsAt = async () => [
      optedIn(
        userAt(1),
        rollingConfig({ incentiveAtStart: 10n ** 16n, incentiveAtEnd: 10n ** 16n }),
      ),
      optedIn(userAt(1), rollingConfig({ start: MATURITY - HOUR / 2n })),
      optedIn(userAt(2)),
    ];
    expect(await checkOf(capacityAt([MIDNIGHT_ID]), { ...deps, configsAt })).toMatchObject({
      blues: [{ demand: 1_510n, shortfall: 5n }],
    });
  });

  it('charges every Blue Market a position could roll into, each at its dearest route', async () => {
    const otherDeployment = getAddress('0xcc1633bc00000000000000000000000000000001');
    const deps = depsOf({
      head: MATURITY,
      liquidityOf: () => 2_000n,
      optedInAt: always(),
      debts: { [userAt(1)]: 1_000n },
    });
    const configsAt = async () => [
      optedIn(userAt(1)),
      optedIn(userAt(1), rollingConfig({ incentiveAtEnd: 2n * 10n ** 16n }), otherDeployment),
      optedIn(userAt(1), rollingConfig({ incentiveAtEnd: 10n ** 16n })),
      optedIn(userAt(1), rollingConfig({ blueId: SECOND_BLUE, incentiveAtEnd: 5n * 10n ** 15n })),
    ];
    expect(await checkOf(capacityAt([MIDNIGHT_ID]), { ...deps, configsAt })).toMatchObject({
      blues: [
        { blueId: BLUE_ID, positions: 1, demand: 1_020n },
        { blueId: SECOND_BLUE, positions: 1, demand: 1_005n },
      ],
    });
  });

  it('charges no route its deployment is not authorized for, however cheap', async () => {
    const otherDeployment = getAddress('0xcc1633bc00000000000000000000000000000001');
    const deps = depsOf({ head: MATURITY, optedInAt: always(), debts: {} });
    const revoked = optedIn(userAt(1));
    const working = optedIn(
      userAt(1),
      rollingConfig({ incentiveAtEnd: 10n ** 16n }),
      otherDeployment,
    );
    const readLens: ReportDeps['readLens'] = async (inputs) =>
      new Map(
        inputs.map(({ deployment, user, configId, config }) => [
          configKey(deployment, user, configId),
          lensOut(config, {
            debt: 1_000n,
            blockTimestamp: 0n,
            blueLiquidity: 1_005n,
            midnightAuthorized: deployment === otherDeployment,
          }),
        ]),
      );
    expect(
      await checkOf(capacityAt([MIDNIGHT_ID]), {
        ...deps,
        configsAt: async () => [revoked, working],
        readLens,
      }),
    ).toMatchObject({ blues: [{ demand: 1_010n, shortfall: 5n }] });
  });

  it('charges nothing for a position with two activated collaterals, which roll refuses', async () => {
    const deps = depsOf({ head: MATURITY, optedInAt: always(), debts: {} });
    const readLens: ReportDeps['readLens'] = async (inputs) =>
      new Map(
        inputs.map(({ deployment, user, configId, config }) => [
          configKey(deployment, user, configId),
          lensOut(config, {
            debt: 600n,
            blockTimestamp: 0n,
            blueLiquidity: 500n,
            collateralBitmap: 0b11n,
            market: midnightMarket(MATURITY, [WETH, CBBTC]),
          }),
        ]),
      );
    expect(
      await checkOf(capacityAt([MIDNIGHT_ID]), {
        ...deps,
        configsAt: async () => [optedIn(userAt(1))],
        readLens,
      }),
    ).toMatchObject({ unread: 0, blues: [{ demand: 0n, shortfall: 0n }] });
  });

  it('counts the positions it missed when the read reaches no Blue Market', async () => {
    const deps = depsOf({
      head: MATURITY,
      optedInAt: always(),
      debts: {},
      unreadable: [userAt(1)],
    });
    expect(
      await checkOf(capacityAt([MIDNIGHT_ID]), {
        ...deps,
        configsAt: async () => [optedIn(userAt(1))],
      }),
    ).toMatchObject({ unread: 1, blues: [] });
  });

  it("charges a position the cheapest route it can still take, at that config's highest incentive", async () => {
    const deps = depsOf({
      head: MATURITY,
      liquidityOf: () => 1_005n,
      optedInAt: always(),
      debts: { [userAt(1)]: 1_000n },
    });
    const configsAt = async () => [
      optedIn(
        userAt(1),
        rollingConfig({ end: MATURITY - 2n * HOUR, incentiveAtEnd: 2n * 10n ** 16n }),
      ),
      optedIn(userAt(1), rollingConfig({ incentiveAtEnd: 10n ** 16n })),
    ];
    expect(await checkOf(capacityAt([MIDNIGHT_ID]), { ...deps, configsAt })).toMatchObject({
      blues: [{ demand: 1_010n, shortfall: 5n }],
    });
  });

  it('checks each Blue Market the read reached, charges none a route lending another token, and counts what it missed', async () => {
    const deps = depsOf({ head: MATURITY, optedInAt: always(), debts: {} });
    const configsAt = async () => [
      optedIn(userAt(1)),
      optedIn(userAt(2), rollingConfig({ blueId: SECOND_BLUE })),
      optedIn(userAt(3)),
    ];
    const outs: Readonly<Record<Address, Parameters<typeof lensOut>[1]>> = {
      [userAt(1)]: { debt: 100n, blockTimestamp: 0n, blueLiquidity: 1_000n },
      [userAt(2)]: {
        debt: 50n,
        blockTimestamp: 0n,
        blueLiquidity: 70n,
        market: midnightMarket(MATURITY, undefined, { loanToken: WETH }),
      },
      [userAt(3)]: { valid: false, isConfig: false, debt: 0n, blockTimestamp: 0n },
    };
    const readLens: ReportDeps['readLens'] = async (inputs) =>
      new Map(
        inputs.map(({ deployment, user, configId, config }) => [
          configKey(deployment, user, configId),
          lensOut(config, outs[user]!),
        ]),
      );
    expect(
      await checkOf(capacityAt([MIDNIGHT_ID]), { ...deps, configsAt, readLens }),
    ).toMatchObject({
      unread: 1,
      blues: [
        { blueId: BLUE_ID, positions: 1, demand: 100n, liquidity: 1_000n },
        { blueId: SECOND_BLUE, positions: 0, demand: 0n, liquidity: 70n },
      ],
    });
  });
});

describe('declareReports', () => {
  it.each<Readonly<{ failure: string; code: string; deps: Partial<ReportDeps> }>>([
    {
      failure: 'a failed block read',
      code: 'rpc_failed',
      deps: {
        blockBefore: async () => {
          throw poisoned(new HttpRequestError({ url: LEAK_URL, details: `refused ${SECRET}` }));
        },
      },
    },
    {
      failure: 'an unread configs read',
      code: 'configs_unread',
      deps: {
        configsAt: async () => {
          throw poisoned(new ReportConfigsError(`refused ${SECRET}`));
        },
      },
    },
    {
      failure: 'a failed rolls read',
      code: 'morpho_api_failed',
      deps: {
        rolls: async () => {
          throw poisoned(new MorphoApiError(`refused ${SECRET}`));
        },
      },
    },
  ])('logs $failure by its code alone', async ({ code, deps }) => {
    const { lines, logger } = recordLogs();
    const { runner } = startReports({ ...deps, logger });

    const warnings = () => lines.filter(({ level }) => level === 'warn');
    try {
      await until(() => warnings().length > 0, 'the failure warning');
    } finally {
      await runner.abandon();
    }
    for (const { fields } of warnings()) expect(Object.values(fields)).toContain(code);

    const logged = JSON.stringify(lines, (_key, value: unknown) =>
      typeof value === 'bigint' ? `${value}` : value,
    );
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain('rpc.example');
  });

  it('runs a catch-up larger than its lane a lane-full at a time, retrying none', async () => {
    const markets = Array.from({ length: 20 }, (_, index) => pad(toHex(index + 1), { size: 32 }));
    const deps = depsOf({ head: MATURITY, optedInAt: always(US), debts: {} });
    const { runner } = startReports({ ...deps, logger: quiet }, markets);
    await until(
      () => deps.asked.blockBefore.length === markets.length * 5 + 1,
      'every report of every market',
    );
    await sleep(100);
    await runner.abandon();
    expect(deps.asked.blockBefore).toHaveLength(markets.length * 5 + 1);
  });

  it('runs every report a catch-up found, even once the lane frees after its window closed', async () => {
    const { logger } = recordLogs();
    const markets = Array.from({ length: 25 }, (_, index) => pad(toHex(index + 1), { size: 32 }));
    const clock = { seconds: MATURITY + CATCH_UP_SECONDS - 1n };
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deps = depsOf({
      head: MATURITY + CATCH_UP_SECONDS * 2n,
      optedInAt: always(US),
      debts: {},
    });
    let started = 0;
    const { runner } = startReports(
      {
        ...deps,
        blockBefore: async (seconds) => {
          started += 1;
          await held;
          return deps.blockBefore(seconds);
        },
        logger,
      },
      markets,
      () => Number(clock.seconds) * 1_000,
    );
    await until(() => started === 1, 'the first report holding the lane');
    clock.seconds = MATURITY + CATCH_UP_SECONDS + 1n;
    release();
    await until(
      () => deps.asked.blockBefore.length === markets.length * 3,
      'every report the catch-up found',
    );
    await runner.abandon();
  });

  it('drops a waiting report once a listing drops its market', async () => {
    const { logger } = recordLogs();
    const markets = Array.from({ length: 25 }, (_, index) => pad(toHex(index + 1), { size: 32 }));
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const deps = depsOf({
      head: MATURITY + CATCH_UP_SECONDS * 2n,
      optedInAt: always(US),
      debts: {},
    });
    let started = 0;
    const { runner, cover } = startReports(
      {
        ...deps,
        blockBefore: async (seconds) => {
          started += 1;
          await held;
          return deps.blockBefore(seconds);
        },
        logger,
      },
      markets,
      () => Number(MATURITY + CATCH_UP_SECONDS - 1n) * 1_000,
    );
    await until(() => started === 1, 'the first report holding the lane');
    cover(markets.slice(0, 14));
    release();
    await until(() => deps.asked.blockBefore.length === 64, 'the reports the lane took');
    await sleep(100);
    await runner.abandon();
    expect(deps.asked.blockBefore).toHaveLength(64);
  });

  it('retries a deadline page whose read failed, at the same deadline block', async () => {
    const deadline = MATURITY - 2n * HOUR;
    const pageBlock: Hex = `0x${(deadline - 1n).toString(16)}`;
    const deps = depsOf({ head: MATURITY, leads: PLANNED, optedInAt: always(US), debts: {} });
    let failed = 0;
    const { runner } = startReports({
      ...deps,
      readLens: async (inputs, hash) => {
        if (hash === pageBlock && failed === 0) {
          failed += 1;
          throw new HttpRequestError({ url: LEAK_URL });
        }
        return deps.readLens(inputs, hash);
      },
      logger: quiet,
    });
    await until(() => deps.asked.lensAt.includes(pageBlock), 'the page read again');
    await runner.abandon();
    expect(failed).toBe(1);
    expect(deps.asked.blockBefore.filter((seconds) => seconds === deadline)).toHaveLength(2);
  });

  it('tries every due report before retrying one that failed, however many fail', async () => {
    const markets = Array.from({ length: 20 }, (_, index) => pad(toHex(index + 1), { size: 32 }));
    const reports = markets.length * 5 + 1;
    const reads: string[] = [];
    const { runner } = startReports(
      {
        configsAt: async () =>
          markets.map((midnightId) => optedIn(US, rollingConfig({ midnightId }))),
        readLens: async (inputs) => {
          const read = new Set(inputs.map(({ config }) => config.midnightId));
          reads.push(read.size === 1 ? [...read][0]! : 'capacity');
          throw new HttpRequestError({ url: LEAK_URL });
        },
        logger: quiet,
      },
      markets,
    );
    await until(() => reads.length >= reports, 'every report tried');
    await runner.abandon();
    const tries = new Map<string, number>();
    for (const read of reads.slice(0, reports)) tries.set(read, (tries.get(read) ?? 0) + 1);
    expect(Object.fromEntries(tries)).toStrictEqual({
      ...Object.fromEntries(markets.map((midnightId) => [midnightId, 5])),
      capacity: 1,
    });
  });

  it('checks capacity again, at the same block, once another market maturing then joins', async () => {
    const other = pad('0x0b', { size: 32 });
    const warnBlock: Hex = `0x${(MATURITY - 5n * HOUR).toString(16)}`;
    const deps = depsOf({ head: MATURITY, optedInAt: always(), debts: {} });
    const spanning: Hex[] = [];
    const { runner, cover } = startReports({
      ...deps,
      configsAt: async () => [
        optedIn(userAt(1)),
        optedIn(userAt(2), rollingConfig({ midnightId: other })),
      ],
      readLens: async (inputs, hash) => {
        if (new Set(inputs.map(({ config }) => config.midnightId)).size > 1) spanning.push(hash);
        return deps.readLens(inputs, hash);
      },
      logger: quiet,
    });
    await until(
      () => deps.asked.lensAt.filter((hash) => hash === warnBlock).length === 2,
      'the warn report and the first check',
    );
    cover([MIDNIGHT_ID, other]);
    await until(() => spanning.length === 1, 'the check over both markets');
    await runner.abandon();
    expect(spanning).toStrictEqual([warnBlock]);
  });
});
