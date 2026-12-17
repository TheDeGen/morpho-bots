import type { KernelHead, Log, TxPayload } from '@repo/kernel';
import type { Address, Hex } from 'viem';

import { MarketUtils as BlueMarketUtils } from '@morpho-org/blue-sdk';
import { MarketUtils as MidnightMarketUtils } from '@morpho-org/midnight-sdk';
import { BlueFallbackRollingAbi } from '@repo/contracts';
import { createReplayer } from '@repo/engine/replay';
import { FakeChain, MemoryStore } from '@repo/kernel/testing';
import { createJournalFileSink, readJournalFile } from '@repo/kit';
import { recordLogs, scenarioHost } from '@repo/kit/testing';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  getAddress,
  pad,
  zeroAddress,
} from 'viem';
import { base } from 'viem/chains';

import type { OptedIn, RollingConfig } from '../../src/discovery/configs';
import type { LensOut } from '../../src/positions';
import type { ScreenResult } from '../../src/screening';
import type { RollerSettings } from '../../src/settings';

import { configIdOf, configKey } from '../../src/discovery/configs';
import { ROLLER_GRAPH } from '../../src/graph';
import { replayGraph } from '../../src/replay';
import { positionKey } from '../../src/roll';
import { startRoller } from '../../src/run';
import { lensOut, optedIn, rollingConfig } from '../fixtures';

const DEPLOYMENT = getAddress('0x7bfa8207b818cc0e23a7abdcbe56572fabca831f');
/** A second deployment whose configs pay an incentive, so the first is always the cheaper. */
export const SECOND_DEPLOYMENT = getAddress('0xcc1633bc00000000000000000000000000000001');
const DEPLOYMENTS = [DEPLOYMENT, SECOND_DEPLOYMENT];
const SECOND_INCENTIVE = 10n ** 16n;
const MIDNIGHT = getAddress('0xAdedD8ab6dE832766Fedf0FaC4992E5C4D3EA18A');
const BLUE = getAddress('0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb');
const CODE_HASH: Hex = `0x${'ab'.repeat(32)}`;
const ACCOUNT = getAddress('0x4444444444444444444444444444444444444444');
const USDC = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
const CBBTC = getAddress('0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf');
const ORACLE = getAddress('0x5555555555555555555555555555555555555555');
const IRM = getAddress('0x46415998764C29aB2a25CbeA6254146D50D22687');
const LLTV = 860_000_000_000_000_000n;
const MAX_SPEND_WEI = 10n ** 16n;
const DEBT = 1_000_000_000n;

const BLUE_PARAMS = {
  loanToken: USDC,
  collateralToken: CBBTC,
  oracle: ORACLE,
  irm: IRM,
  lltv: LLTV,
};
const BLUE_ID = BlueMarketUtils.getMarketId(BLUE_PARAMS) as Hex;

const marketOf = (maturity: bigint) => ({
  chainId: 8453n,
  midnight: MIDNIGHT,
  loanToken: USDC,
  collateralParams: [{ token: CBBTC, lltv: LLTV, liquidationCursor: 0n, oracle: ORACLE }],
  maturity,
  rcfThreshold: 1n,
  enterGate: zeroAddress,
  liquidatorGate: zeroAddress,
});

export const userAt = (index: number) =>
  getAddress(pad(`0x${(index + 0x100).toString(16)}`, { size: 20 }));

/** One borrower's position in the scenario's one Midnight Market, and its one config. */
export type Borrower = {
  user: Address;
  debt: bigint;
  enabled: boolean;
  locked?: boolean;
};

/** The world the scenario's fake reads see: one market maturing at `maturity`, in chain seconds. */
export type World = {
  maturity: bigint;
  /** The config's `end`, at maturity unless set. */
  end?: bigint;
  borrowers: Map<Address, Borrower>;
  blueLiquidity: bigint;
  lensFails: boolean;
  scanFails: boolean;
  /** How many rolls the fake simulation has been asked about. */
  simulations: number;
  simulateReverts: boolean;
  /** The deployments every borrower has a config on. */
  deployments: readonly Address[];
  /** Deployments the borrowers have not authorized on Midnight, whose rolls revert. */
  unauthorized: Set<Address>;
  /** Borrowers screening blocks; every other borrower is approved while screening answers. */
  blocked: Set<Address>;
  /** While set, neither screening source answers. */
  screeningDown: boolean;
  screens: number;
};

/** The fake screen over `world`: Hypernative's verdict, or none while screening is down. */
const screenOf =
  (world: World) =>
  async (user: Address): Promise<ScreenResult> => {
    world.screens += 1;
    if (world.screeningDown)
      return {
        verdict: 'unknown',
        hypernative: { failure: 'status', status: 503 },
        oracle: 'rpc_failed',
      };
    return { verdict: world.blocked.has(user) ? 'blocked' : 'approved', source: 'hypernative' };
  };

const configOf = (world: World, deployment: Address = DEPLOYMENT): RollingConfig => {
  const incentive = deployment === DEPLOYMENT ? 0n : SECOND_INCENTIVE;
  return rollingConfig({
    midnightId: MidnightMarketUtils.toId(marketOf(world.maturity)),
    blueId: BLUE_ID,
    start: world.maturity - 6n * 3_600n,
    end: world.end ?? world.maturity,
    incentiveAtStart: incentive,
    incentiveAtEnd: incentive,
  });
};

const optedInsOf = (world: World, user: Address) =>
  world.deployments.map((deployment) => optedIn(user, configOf(world, deployment), deployment));

export const keyOf = (world: World, user: Address) => positionKey(configOf(world).midnightId, user);

/** The key the configs level holds the scenario's market under. */
export const marketKeyOf = (world: World) => configOf(world).midnightId.toLowerCase() as Hex;

const outOf = (
  world: World,
  borrower: Borrower,
  { timestamp, deployment }: { timestamp: bigint; deployment: Address },
) =>
  lensOut(configOf(world, deployment), {
    isConfig: borrower.enabled,
    midnightAuthorized: !world.unauthorized.has(deployment),
    locked: borrower.locked ?? false,
    blockTimestamp: timestamp,
    debt: borrower.debt,
    collateral: 10n ** 8n,
    blueLiquidity: world.blueLiquidity,
    market: marketOf(world.maturity),
    blueMarketParams: BLUE_PARAMS,
  });

const rolledUser = (payload: TxPayload) => {
  if (!DEPLOYMENTS.includes(payload.to as Address)) return undefined;
  const { functionName, args } = decodeFunctionData({
    abi: BlueFallbackRollingAbi,
    data: payload.data as Hex,
  });
  return functionName === 'roll' ? args[2] : undefined;
};

const rollLog = (
  world: World,
  deployment: Address,
  { user, debt }: { user: Address; debt: bigint },
): Log => {
  const config = configOf(world, deployment);
  return {
    address: deployment,
    topics: encodeEventTopics({
      abi: BlueFallbackRollingAbi,
      eventName: 'Roll',
      args: { user, midnightId: config.midnightId, blueId: config.blueId },
    }) as Hex[],
    data: encodeAbiParameters(
      [
        { type: 'address' },
        { type: 'bytes32' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'uint256' },
      ],
      [ACCOUNT, configIdOf(config), debt, 10n ** 8n, 0n],
    ),
  };
};

/**
 * A fake chain whose mined `roll` repays its borrower's Midnight debt when the borrower still has
 * debt and an enabled config, and logs `Roll` as the deployment would; anything else reverts.
 */
/** What each fake chain signed, by hash, so a test reads the rolls it sent from the chain. */
const signedPayloads = new WeakMap<FakeChain, Map<string, TxPayload>>();

const rollChain = (world: World) => {
  const chain = new FakeChain();
  const payloads = new Map<string, TxPayload>();
  signedPayloads.set(chain, payloads);
  const logs = new Map<TxPayload, Log[]>();
  const logsOf = (hash: string): Log[] => {
    const payload = payloads.get(hash);
    return (payload && logs.get(payload)) ?? [];
  };
  const signTx = chain.effects.signTx.bind(chain.effects);
  chain.effects = {
    ...chain.effects,
    signTx: async (payload, candidate, guard) => {
      const signed = await signTx(payload, candidate, guard);
      if (signed !== 'capped') payloads.set(signed.hash, payload);
      return signed;
    },
  };
  const { receipt, nonceTx } = chain;
  chain.receipt = async (hash) => {
    const found = await receipt(hash);
    return found && { ...found, logs: logsOf(hash) as never[] };
  };
  chain.nonceTx = async (nonce) => {
    const found = await nonceTx(nonce);
    return found && { ...found, logs: logsOf(found.hash) as never[] };
  };
  chain.onMined = (payload) => {
    const user = rolledUser(payload);
    const borrower = user && world.borrowers.get(user);
    const deployment = payload.to as Address;
    if (!borrower || borrower.debt === 0n || !borrower.enabled) return 'reverted';
    if (world.unauthorized.has(deployment)) return 'reverted';
    logs.set(payload, [rollLog(world, deployment, { user: borrower.user, debt: borrower.debt })]);
    borrower.debt = 0n;
    return 'success';
  };
  return chain;
};

const JOURNAL_CAPACITY_BYTES = 16 * 1024 * 1024;
const JOURNAL_RUN_CAP_BYTES = 1024 * 1024 * 1024;

/** The settings a live run on Base records, over the scenario's deployments and Blue Market. */
export const testSettings = (): RollerSettings => ({
  runId: 'run',
  chainId: base.id,
  account: ACCOUNT,
  midnight: MIDNIGHT,
  blue: BLUE,
  deployments: DEPLOYMENTS.map((address) => ({ address, codeHash: CODE_HASH, fromBlock: 0n })),
  blueMarkets: [BLUE_ID],
  schedule: { leadSeconds: 3_600, warnSeconds: 18_000, pageSeconds: 0 },
  minDebts: [{ loanToken: USDC, assets: 0n }],
  morphoApiOrigin: 'https://api.morpho.org',
  kernel: {
    maxFeePerGasWei: 10n ** 9n,
    maxSpendWei: MAX_SPEND_WEI,
    maxGasLimit: 1_000_000n,
    finality: 'safe',
    enrollment: 'enrolling',
  },
  timing: {
    configsEveryMs: 50,
    configsValidMs: 60_000,
    positionsValidMs: 60_000,
    reportsEveryMs: 3_600_000,
  },
  listingMaxAgeMs: 600_000,
  maxReservations: 4,
  backoff: { baseBlocks: 1, maxBlocks: 4 },
});

/** Journals through the real file sink, under the run id and settings a live run would record. */
const fileJournal = async (settings: RollerSettings) => {
  const directory = await mkdtemp(join(tmpdir(), 'roller-journal-'));
  const created = await createJournalFileSink({
    directory,
    graph: ROLLER_GRAPH,
    build: { revision: '0d58dd8e5', imageTag: 'test' },
    capacityBytes: JOURNAL_CAPACITY_BYTES,
    runCapBytes: JOURNAL_RUN_CAP_BYTES,
    runId: settings.runId,
    settings,
  });
  return { path: created.path, directory, journal: created.journal };
};

/** Rebuilds the graph from the file's header alone, and fails unless the file ended clean and every step replays exactly. */
const replayFile = async (path: string) => {
  let replayer: ReturnType<typeof createReplayer> | undefined;
  let steps = 0;
  for await (const read of readJournalFile(path)) {
    if (read.kind === 'header') replayer = createReplayer(replayGraph(read.header));
    else if (read.kind === 'entry') {
      const replayed = replayer!.apply(read.entry);
      if (replayed.kind === 'diverged')
        throw new Error(`the journal diverged at line ${read.line}: ${replayed.reason}`);
      if (replayed.kind === 'step') steps += 1;
    } else if (read.status !== 'clean' || !replayer)
      throw new Error(`the journal file is unreadable: ${read.status}`);
  }
  return steps;
};

/** The scenario's fake reads over `world`, pinned to `chain`'s blocks and timed by `now`. */
const sourcesOf = (chain: FakeChain, world: World, now: () => number) => {
  const seconds = () => BigInt(Math.floor(now() / 1_000));
  /** Each head's time, fixed the first time it is asked for, as a block's is. */
  const times = new Map<string, bigint>();
  const timeOf = (head: KernelHead) => {
    const time = times.get(head.hash) ?? seconds();
    times.set(head.hash, time);
    return time;
  };
  const pinned = (head: KernelHead) => {
    if (chain.blockAt(head.number).hash !== head.hash) throw new Error('no block with that hash');
  };
  return {
    configs: {
      scan: async (head: KernelHead) => {
        if (world.scanFails) throw new Error('the configs scan failed');
        return {
          coverage: 'complete' as const,
          events: 0,
          configs: [...world.borrowers.values()]
            .filter(({ enabled }) => enabled)
            .flatMap(({ user }) => optedInsOf(world, user)),
          markets:
            world.borrowers.size > 0 ? [configOf(world).midnightId.toLowerCase() as Hex] : [],
          basis: { block: head.number, blockHash: head.hash as Hex },
        };
      },
      maturities: async (ids: readonly Hex[]) =>
        new Map(ids.map((id) => [id, world.maturity] as const)),
      listed: async () => new Set([configOf(world).midnightId.toLowerCase() as Hex]),
    },
    positions: {
      headTime: async (head: KernelHead) => timeOf(head),
      readLens: async (
        inputs: readonly Pick<OptedIn, 'deployment' | 'user' | 'config'>[],
        head: KernelHead,
      ) => {
        pinned(head);
        if (world.lensFails) throw new Error('the lens read failed');
        return new Map(
          inputs.flatMap(({ deployment, user, config }) => {
            const borrower = world.borrowers.get(user);
            return borrower
              ? [
                  [
                    configKey(deployment, user, configIdOf(config)),
                    outOf(world, borrower, { timestamp: timeOf(head), deployment }),
                  ] as const,
                ]
              : [];
          }),
        );
      },
    },
    reports: {
      blockBefore: async () => undefined,
      finalized: async () => 0,
      configsAt: async () => [],
      readLens: async () => new Map<string, LensOut>(),
      rolls: async () => [],
    },
  };
};

export const worldMaturingIn = (minutes: number, now = Date.now()): World => ({
  maturity: BigInt(Math.floor(now / 1_000) + minutes * 60),
  borrowers: new Map(),
  blueLiquidity: 10n ** 15n,
  lensFails: false,
  scanFails: false,
  simulations: 0,
  simulateReverts: false,
  deployments: [DEPLOYMENT],
  unauthorized: new Set(),
  blocked: new Set(),
  screeningDown: false,
  screens: 0,
});

export const addBorrower = (world: World, index: number, borrower: Partial<Borrower> = {}) => {
  const user = userAt(index);
  const added = { user, debt: DEBT, enabled: true, ...borrower };
  world.borrowers.set(user, added);
  return added;
};

/**
 * The live roller against a {@link rollChain}, with every clock and read under the test's control.
 * It journals to a file, and its `shutdown`, once however often called, replays that file.
 */
export const startBot = async (
  parameters: Readonly<{
    world: World;
    chain?: FakeChain;
    store?: MemoryStore;
    enrollment?: 'enrolling' | 'enrolled';
    now?: () => number;
    positionsValidMs?: number;
    runId?: string;
    schedule?: RollerSettings['schedule'];
    minDebt?: bigint;
  }>,
) => {
  const { world } = parameters;
  const now = parameters.now ?? Date.now;
  const chain = parameters.chain ?? rollChain(world);
  const store = parameters.store ?? new MemoryStore();
  const { lines, logger } = recordLogs();
  const read = sourcesOf(chain, world, now);
  const defaults = testSettings();
  const settings: RollerSettings = {
    ...defaults,
    ...(parameters.runId !== undefined && { runId: parameters.runId }),
    schedule: parameters.schedule ?? defaults.schedule,
    minDebts: [{ loanToken: USDC, assets: parameters.minDebt ?? 0n }],
    kernel: { ...defaults.kernel, enrollment: parameters.enrollment ?? 'enrolling' },
    timing: {
      ...defaults.timing,
      positionsValidMs: parameters.positionsValidMs ?? defaults.timing.positionsValidMs,
    },
  };
  const file = await fileJournal(settings);
  const bot = await startRoller(settings, {
    kernel: scenarioHost(chain, store),
    configs: read.configs,
    positions: read.positions,
    reports: read.reports,
    simulate: async (to) => {
      world.simulations++;
      return world.simulateReverts || world.unauthorized.has(to)
        ? { status: 'revert', reason: 'Unauthorized()' }
        : { status: 'ok' };
    },
    readFees: async () => ({
      estimatedGas: 100_000n,
      baseFeePerGas: 1n,
      l1Data: 0n,
      tip: undefined,
    }),
    screen: screenOf(world),
    logger,
    now,
    journal: file.journal,
  });
  let shutdown: Promise<number> | undefined;
  const mining = (on: boolean) => chain.mining(on, { blockMs: 20 });
  return {
    ...bot,
    chain,
    store,
    world,
    lines,
    mining,
    state: () => bot.runner.read(bot.nodes.kernel.nodes.state)!,
    /** The deployment each transaction the chain signed was sent to, in signing order. */
    signedTargets: () =>
      chain.signed.map((hash) => signedPayloads.get(chain)?.get(hash)?.to as Address | undefined),
    /** The borrower each transaction the chain signed rolls, in signing order. */
    signedUsers: () =>
      chain.signed.map((hash) => {
        const payload = signedPayloads.get(chain)?.get(hash);
        return payload && rolledUser(payload);
      }),
    events: (event: string) => lines.filter((line) => line.event === event),
    settings,
    journalPath: file.path,
    shutdown: () =>
      (shutdown ??= (async () => {
        mining(false);
        await bot.runner.abandon();
        try {
          return await replayFile(file.path);
        } finally {
          await rm(file.directory, { recursive: true, force: true });
        }
      })()),
  };
};
