import type { GraphBuilder, Keyed, State } from '@repo/engine';
import type { Logger } from '@repo/kit';
import type { Address, Client, Hex } from 'viem';

import { emitTo, every, lane, watch } from '@repo/engine';
import { tryCatch, zeroFloorSub } from '@repo/utils';
import { isAddressEqual } from 'viem';
import { getBlock } from 'viem/actions';

import type { OptedIn } from './discovery/configs';
import type { MarketTransaction } from './discovery/morpho-api';
import type { LensOut } from './positions';
import type { PositionReading } from './roll';
import type { ConfigReading } from './rollable';
import type { RollerSettings } from './settings';
import type { MarketEntry } from './sources';

import { PendingBlockError } from './errors';
import { failureCode } from './failure';
import { groupPositions } from './roll';
import {
  anyConfigPerPosition,
  blueBorrow,
  highestIncentive,
  isUsableRoute,
  minDebtOf,
  routesPerPosition,
} from './rollable';

/** How far back a start runs the reports it missed. */
export const CATCH_UP_SECONDS = 24n * 60n * 60n;
const REPORTS_QUEUE = 64;

export type ReportKind = 'warn' | 'engaged' | 'residual' | 'page' | 'summary';

/** How long before maturity each report reads, in seconds. */
export type ReportLeads = Readonly<Record<ReportKind, bigint>>;

/**
 * `warn` before rolling starts, `engaged` as it starts, `page` at the attempt deadline. Reports fall
 * due in this order, so a `page` at maturity never delays a residual.
 */
export const reportLeads = (schedule: RollerSettings['schedule']): ReportLeads => ({
  warn: BigInt(schedule.warnSeconds),
  engaged: BigInt(schedule.leadSeconds),
  residual: 0n,
  page: BigInt(schedule.pageSeconds),
  summary: 0n,
});

/** A Midnight Market any config was ever enabled for, and its maturity. */
type MarketScope = Readonly<{ midnightId: Hex; maturity: bigint }>;

export type ReportRequest = MarketScope & Readonly<{ id: string; kind: ReportKind }>;

/** A capacity check at the warning point, once per maturity: markets maturing together share Blue Markets. */
export type CapacityRequest = Readonly<{
  id: string;
  kind: 'capacity';
  maturity: bigint;
  midnightIds: readonly Hex[];
}>;

/** Whether a report ran to the end; one that did not runs again on a later tick. */
type ReportOutcome = Readonly<{ id: string; done: boolean }>;

/** When a report of `kind` reads, in chain seconds. */
export const pointOf = (kind: ReportKind, maturity: bigint, leads: ReportLeads) =>
  maturity - leads[kind];

/** The markets the configs source holds, with their maturities. */
export const marketsOf = (configs: Keyed<MarketEntry>): MarketScope[] =>
  Object.values(configs.keys).flatMap((record) =>
    record.status === 'present'
      ? [{ midnightId: record.value.midnightId, maturity: record.value.maturity }]
      : [],
  );

/**
 * The reports due at `seconds`, kind by kind: each whose point has passed within
 * {@link CATCH_UP_SECONDS} and is not `held`, by having run or running now.
 */
export const reportsDue = ({
  markets,
  seconds,
  held,
  leads,
}: Readonly<{
  markets: readonly MarketScope[];
  seconds: bigint;
  held: ReadonlySet<string>;
  leads: ReportLeads;
}>): ReportRequest[] =>
  (Object.keys(leads) as ReportKind[]).flatMap((kind) =>
    markets.flatMap((market) => {
      const id = `${kind}:${market.midnightId}:${market.maturity}`;
      const point = pointOf(kind, market.maturity, leads);
      const due = point <= seconds && seconds - point < CATCH_UP_SECONDS && !held.has(id);
      return due ? [{ ...market, id, kind }] : [];
    }),
  );

/**
 * The capacity checks due at `seconds`, one per maturity whose warning point passed as
 * {@link reportsDue}'s, and again whenever the markets known to mature then change.
 */
const capacityDue = ({
  markets,
  seconds,
  held,
  leads,
}: Parameters<typeof reportsDue>[0]): CapacityRequest[] =>
  [...new Set(markets.map(({ maturity }) => maturity))].flatMap((maturity) => {
    const point = maturity - leads.warn;
    const midnightIds = markets
      .flatMap((market) => (market.maturity === maturity ? [market.midnightId] : []))
      .toSorted();
    const id = `capacity:${maturity}:${midnightIds.join(',')}`;
    const due = point <= seconds && seconds - point < CATCH_UP_SECONDS && !held.has(id);
    return due ? [{ id, kind: 'capacity' as const, maturity, midnightIds }] : [];
  });

export type ReportBlock = Readonly<{ number: number; hash: Hex; timestamp: bigint }>;

const reportBlock = (
  block: Readonly<{ number: bigint | null; hash: Hex | null; timestamp: bigint }>,
) => {
  if (block.number === null || block.hash === null) throw new PendingBlockError();
  return { number: Number(block.number), hash: block.hash, timestamp: block.timestamp };
};

/** {@link ReportDeps.blockBefore} over `client`. */
export const blockBeforeOn =
  (client: Client) =>
  async (seconds: bigint): Promise<ReportBlock | undefined> => {
    const latest = reportBlock(await getBlock(client));
    if (latest.timestamp < seconds) return undefined;
    const at = async (blockNumber: bigint) => reportBlock(await getBlock(client, { blockNumber }));
    let [low, high] = [0n, BigInt(latest.number)];
    while (high - low > 1n) {
      const middle = (low + high) / 2n;
      if ((await at(middle)).timestamp < seconds) low = middle;
      else high = middle;
    }
    return at(low);
  };

export type ReportDeps = Readonly<{
  /** The last block before `seconds`, or `undefined` while the chain has not reached `seconds`. */
  blockBefore: (seconds: bigint) => Promise<ReportBlock | undefined>;
  finalized: () => Promise<number>;
  /** Every config enabled as of `block`. */
  configsAt: (block: ReportBlock) => Promise<readonly OptedIn[]>;
  readLens: (inputs: readonly OptedIn[], blockHash: Hex) => Promise<Map<string, LensOut>>;
  rolls: (midnightId: Hex, signal: AbortSignal) => Promise<readonly MarketTransaction[]>;
  /** The account this bot rolls from. */
  account: Address;
  leads: ReportLeads;
  minDebts: RollerSettings['minDebts'];
  logger: Logger;
}>;

/** A report that names each position still with debt, and warns while any is or went unread. */
const flagsDebt = (kind: ReportKind) => kind === 'warn' || kind === 'page' || kind === 'residual';

const belowFloor = (out: LensOut, minDebts: ReportDeps['minDebts']) => {
  const minDebt = minDebtOf(minDebts, out.market.loanToken);
  return minDebt !== undefined && out.debt < minDebt;
};

/**
 * Each position whose config is enabled at the block, those of them whose debt the floor excludes,
 * and those still with debt at the floor or above.
 */
const standing = (positions: readonly PositionReading[], minDebts: ReportDeps['minDebts']) => {
  const unreadable = positions.filter(({ readings }) => !readings.some(({ out }) => out.valid));
  const optedIn = positions.filter(({ readings }) => readings.some(({ out }) => out.isConfig));
  const indebted = optedIn.flatMap(({ user, readings }) => {
    const out = readings.find((reading) => reading.out.valid)?.out;
    if (out === undefined || out.debt === 0n) return [];
    return [{ user, debt: out.debt, excluded: belowFloor(out, minDebts) }];
  });
  const withDebt = indebted.flatMap(({ user, debt, excluded }) =>
    excluded ? [] : [{ user, debt }],
  );
  return { optedIn, withDebt, belowFloor: indebted.length - withDebt.length, unreadable };
};

/** The positions rolled by the bot and by other callers up to maturity, from the Morpho API. */
const rolledBy = async (request: ReportRequest, deps: ReportDeps, signal: AbortSignal) => {
  const rolls = (await deps.rolls(request.midnightId, signal)).filter(
    ({ createdAt }) => BigInt(createdAt) <= request.maturity,
  );
  const accounts = (ours: boolean) =>
    new Set(
      rolls
        .filter(({ caller }) => isAddressEqual(caller, deps.account) === ours)
        .map(({ account }) => account),
    ).size;
  return { rolledByUs: accounts(true), rolledByOtherCallers: accounts(false) };
};

/** What a report found at its block: logged as `rolling.<kind>` with every other field. */
type MaturityReport = Readonly<{
  kind: ReportKind;
  midnightId: Hex;
  maturity: bigint;
  block: number;
  blockTimestamp: bigint;
  optedIn: number;
  withDebt: number;
  debt: bigint;
  belowFloor: number;
  unread: number;
  positions?: readonly Readonly<{ user: Address; debt: bigint }>[];
  rolledByUs?: number;
  rolledByOtherCallers?: number;
}>;

/** `done: false` to be tried again on a later tick; a done run carries its report unless it skipped. */
type ReportRun = Readonly<{ done: false }> | Readonly<{ done: true; report?: MaturityReport }>;

/** One destination Blue Market's demand against its liquidity, each logged as `rolling.capacity`. */
type BlueCapacity = Readonly<{
  blueId: Hex;
  positions: number;
  demand: bigint;
  liquidity: bigint;
  shortfall: bigint;
}>;

/**
 * `done: false` to be tried again on a later tick. A done check carries what it found unless it
 * skipped; empty `blues` means the read reached no Blue Market.
 */
type CapacityRun =
  | Readonly<{ done: false }>
  | Readonly<{
      done: true;
      check?: Readonly<{ block: number; unread: number; blues: readonly BlueCapacity[] }>;
    }>;

/**
 * Reports at a named block over the positions opted in as of it, so a rerun reports the same thing
 * and a later disable never drops one: `warn` and `engaged` at the last block by their point, the
 * others at the last block before it, so a `page` at maturity reads the residual's block. `summary`
 * waits for its block to be final.
 */
export const runReport = async (
  request: ReportRequest,
  deps: ReportDeps,
  signal: AbortSignal,
): Promise<ReportRun> => {
  const { kind, midnightId, maturity } = request;
  const point = pointOf(kind, maturity, deps.leads);
  const block = await deps.blockBefore(kind === 'warn' || kind === 'engaged' ? point + 1n : point);
  if (block === undefined) return { done: false };
  if (kind === 'summary' && (await deps.finalized()) < block.number) return { done: false };
  const configs = anyConfigPerPosition(
    (await deps.configsAt(block)).filter(
      ({ config }) => config.midnightId.toLowerCase() === midnightId,
    ),
  );
  if (configs.length === 0 && kind !== 'summary' && kind !== 'page') return { done: true };
  const read = configs.length === 0 ? new Map() : await deps.readLens(configs, block.hash);
  const { entries, failed } = groupPositions(configs, read);
  const state = standing(Object.values(entries), deps.minDebts);
  const fields = {
    midnightId,
    maturity,
    block: block.number,
    blockTimestamp: block.timestamp,
    optedIn: state.optedIn.length,
    withDebt: state.withDebt.length,
    debt: state.withDebt.reduce((sum, { debt }) => sum + debt, 0n),
    belowFloor: state.belowFloor,
    unread: failed.length + state.unreadable.length,
    ...(flagsDebt(kind) && { positions: state.withDebt }),
    ...(kind === 'summary' && (await rolledBy(request, deps, signal))),
  };
  const report: MaturityReport = { kind, ...fields };
  deps.logger[flagsReport(report) ? 'warn' : 'info'](`rolling.${kind}`, fields);
  return { done: true, report };
};

/** Per Blue Market, the most any usable route into it pays: what a roll there borrows at worst. */
const priceByBlue = (usable: readonly ConfigReading[]) => {
  const prices = new Map<Hex, bigint>();
  for (const { optedIn } of usable) {
    const incentive = highestIncentive(optedIn.config);
    const current = prices.get(optedIn.config.blueId);
    if (current === undefined || incentive > current) prices.set(optedIn.config.blueId, incentive);
  }
  return prices;
};

/**
 * At the warning block, per destination Blue Market the read reached, the most that rolling the
 * maturity's positions still with debt could borrow there, against its liquidity. A position counts
 * against every Blue Market it has a usable route into, at that market's {@link priceByBlue}, as its
 * roll may land in any of them; `unread` counts the positions with a route the read missed, and a
 * read that reached no Blue Market logs them alone.
 */
export const runCapacity = async (
  { maturity, midnightIds }: CapacityRequest,
  deps: ReportDeps,
): Promise<CapacityRun> => {
  const block = await deps.blockBefore(maturity - deps.leads.warn + 1n);
  if (block === undefined) return { done: false };
  const markets = new Set<string>(midnightIds);
  const routes = routesPerPosition(
    (await deps.configsAt(block)).filter(({ config }) =>
      markets.has(config.midnightId.toLowerCase()),
    ),
    maturity - deps.leads.engaged,
    maturity,
  );
  if (routes.length === 0) return { done: true };
  const { entries, failed } = groupPositions(routes, await deps.readLens(routes, block.hash));
  const positions = Object.values(entries).map(({ readings }) => readings);
  const unread =
    failed.length + positions.filter((readings) => readings.some(({ out }) => !out.valid)).length;
  const charged = positions.flatMap((readings) => {
    const usable = readings.filter(isUsableRoute);
    const [reading] = usable;
    if (reading === undefined || reading.out.debt === 0n || belowFloor(reading.out, deps.minDebts))
      return [];
    return [...priceByBlue(usable)].map(([blueId, incentive]) => ({ reading, blueId, incentive }));
  });
  const liquidity = new Map(
    positions
      .flat()
      .flatMap(({ optedIn, out }) =>
        out.valid ? [[optedIn.config.blueId, out.blueLiquidity] as const] : [],
      ),
  );
  const blues = [...liquidity].map(([blueId, available]): BlueCapacity => {
    const routed = charged.filter((route) => route.blueId === blueId);
    const demand = routed.reduce(
      (sum, { reading, incentive }) => sum + blueBorrow(reading, incentive),
      0n,
    );
    return {
      blueId,
      positions: routed.length,
      demand,
      liquidity: available,
      shortfall: zeroFloorSub(demand, available),
    };
  });
  const check = { block: block.number, unread };
  if (blues.length === 0) deps.logger.warn('rolling.capacity', { maturity, midnightIds, ...check });
  for (const blue of blues)
    deps.logger[blue.shortfall > 0n || unread > 0 ? 'warn' : 'info']('rolling.capacity', {
      maturity,
      midnightIds,
      ...check,
      ...blue,
    });
  return { done: true, check: { ...check, blues } };
};

/** Whether a report is logged at warn: a flagged page is what a deadline alert pages on. */
export const flagsReport = ({ kind, withDebt, unread }: MaturityReport) =>
  flagsDebt(kind) && (withDebt > 0 || unread > 0);

const midnightIdsOf = (request: ReportRequest | CapacityRequest) =>
  request.kind === 'capacity' ? request.midnightIds : [request.midnightId];

/**
 * Engine state resets on restart, so a start reruns every report whose point fell within
 * {@link CATCH_UP_SECONDS}, no more at once than the lane holds. The rest wait until each has been
 * tried once, past that window if need be, unless a listing drops their market first; a report that
 * ran without finishing waits behind every one not yet tried.
 */
export const declareReports = (
  g: GraphBuilder,
  options: Readonly<{
    configs: State<Keyed<MarketEntry>>;
    everyMs: number;
    deps: ReportDeps;
  }>,
) => {
  const clock = g.clock('reports.clock', { everyMs: options.everyMs, value: (now) => now });
  const requests = g.node<ReportRequest | CapacityRequest>('reports.requests');
  const outcomes = g.node<ReportOutcome>('reports.outcomes');
  g.fold('reports.schedule', {
    reads: { at: every(clock), configs: watch(options.configs), outcome: every(outcomes) },
    emits: [requests],
    initial: {
      markets: [] as readonly MarketScope[],
      done: [] as readonly string[],
      running: [] as readonly string[],
      retried: [] as readonly string[],
      waiting: [] as readonly (ReportRequest | CapacityRequest)[],
    },
    applyInput: (state, input) => {
      if (input.from === 'configs') {
        const configs = input.value.value;
        return { state: configs ? { ...state, markets: marketsOf(configs) } : state };
      }
      if (input.from === 'outcome') {
        const { id, done } = input.value;
        const others = (ids: readonly string[]) => ids.filter((other) => other !== id);
        return {
          state: {
            ...state,
            done: done ? [...state.done, id] : state.done,
            running: others(state.running),
            retried: done ? others(state.retried) : [...others(state.retried), id],
          },
        };
      }
      const retried = new Map(state.retried.map((id, index) => [id, index]));
      const held = new Set([...state.done, ...state.running]);
      const seconds = BigInt(Math.floor(input.value / 1_000));
      const inScope = new Set<string>(state.markets.map(({ midnightId }) => midnightId));
      const waiting = state.waiting.filter(
        (request) =>
          !held.has(request.id) &&
          (seconds > request.maturity + CATCH_UP_SECONDS ||
            midnightIdsOf(request).every((midnightId) => inScope.has(midnightId))),
      );
      const scope = {
        markets: state.markets,
        seconds,
        held: new Set([...held, ...waiting.map(({ id }) => id)]),
        leads: options.deps.leads,
      };
      const candidates = [...waiting, ...reportsDue(scope), ...capacityDue(scope)].toSorted(
        (left, right) => (retried.get(left.id) ?? -1) - (retried.get(right.id) ?? -1),
      );
      const room = REPORTS_QUEUE - state.running.length;
      const due = candidates.slice(0, room);
      return {
        state: {
          ...state,
          running: [...state.running, ...due.map(({ id }) => id)],
          waiting: candidates.slice(room),
        },
        emit: due.map((request) => emitTo(requests, request)),
      };
    },
  });
  g.effect('reports.run', {
    requests: { request: every(requests) },
    results: outcomes,
    lane: lane('reports', { concurrency: 1, queue: REPORTS_QUEUE }),
    handle: async ({ value: request }, context) => {
      const ran = await tryCatch(
        request.kind === 'capacity'
          ? runCapacity(request, options.deps)
          : runReport(request, options.deps, context.signal),
      );
      if (ran.error)
        options.deps.logger.warn('rolling.report_failed', {
          kind: request.kind,
          ...(request.kind === 'capacity'
            ? { maturity: request.maturity }
            : { midnightId: request.midnightId }),
          code: failureCode(ran.error),
        });
      context.write({ id: request.id, done: ran.data?.done === true });
    },
  });
};
