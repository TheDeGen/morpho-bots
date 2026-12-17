import type { ChildProcess } from 'node:child_process';
import type { Address, Hex } from 'viem';

import { BlueFallbackRollingAbi, MidnightAbi, MorphoAbi } from '@repo/contracts';
import { base, createDeploylessClient, createLogger } from '@repo/kit';
import { bigintMin, tryCatch } from '@repo/utils';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  BaseError,
  ContractFunctionRevertedError,
  createTestClient,
  getAddress,
  http,
  isAddressEqual,
  parseEther,
  publicActions,
  stringify,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { CheckedConfig, Config } from '../../src/config';

import { checkSetup, loadConfig } from '../../src/config';
import { positionKey } from '../../src/roll';
import { startRollerBot } from '../../src/run';

const FORK_URL = process.env.RPC_URL_8453;
/** The rehearsal checks rolls, not screening, which makes no live call here. */
const approveEveryone = async () => ({ verdict: 'approved', source: 'hypernative' }) as const;
/** See docs/CONVENTIONS.md#anvil-ports. */
const PORT = 8554;
const DEPLOYMENT = '0x7bfa8207b818cc0e23a7abdcbe56572fabca831f';
const DEPLOYMENT_BLOCK = 50_830_304;
/** Two weeks before the maturity. */
const FORK_BLOCK = 57_079_380n;
const CODE_HASH = '0x769d0a5a26ce108a5197f691f339bb0a84c2159da23ae0e1df626cfb56f2b847';
const BLUE_ID = '0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836';
const MIDNIGHT_ID: Hex = '0x6cb9f4a081803895ee5f8cb611c9a7ad7ccadd88d8a8343f478d9e5646efecac';
const MATURITY = 1_795_791_600n;
/** A one-hour lead: rolling starts an hour before maturity, and the bot starts 15 minutes into it. */
const LEAD_MINUTES = 60n;
const START = MATURITY - (LEAD_MINUTES - 15n) * 60n;
const BLOCK_MS = 2_000;
const RPC_READY_MS = 60_000;
const CONVERGE_MS = 15 * 60_000;
const SETUP_TIMEOUT_MS = 5 * 60_000;
const PHASE_TIMEOUT_MS = 20 * 60_000;

const LOG_CHUNK_BLOCKS = 50_000n;

/** `roll` with Midnight's errors, so a revert reads by name; Blue reverts with strings. */
const ROLL_ABI = [...BlueFallbackRollingAbi, ...MidnightAbi.filter(({ type }) => type === 'error')];

const revertOf = (error: Error) => {
  const reverted =
    error instanceof BaseError
      ? error.walk((cause) => cause instanceof ContractFunctionRevertedError)
      : null;
  if (reverted instanceof ContractFunctionRevertedError)
    return reverted.data?.errorName ?? reverted.reason ?? reverted.shortMessage;
  return error instanceof BaseError ? error.shortMessage : error.message;
};

type TestClient = ReturnType<typeof testClientOf>;

const testClientOf = (rpcUrl: string) =>
  createTestClient({ chain: base, mode: 'anvil', transport: http(rpcUrl) }).extend(publicActions);

/** Its output is not echoed: anvil's errors quote the fork URL, which may carry a key. */
const waitForRpc = async (rpcUrl: string, anvil: ChildProcess) => {
  const deadline = Date.now() + RPC_READY_MS;
  while (Date.now() < deadline) {
    if (anvil.exitCode !== null) throw new Error(`anvil exited with code ${anvil.exitCode}`);
    const answered = await testClientOf(rpcUrl)
      .getBlockNumber()
      .then(() => true)
      .catch(() => false);
    if (answered) return;
    await sleep(200);
  }
  throw new Error(`anvil at ${rpcUrl} did not answer within ${RPC_READY_MS}ms`);
};

const until = async (done: () => Promise<boolean>, what: string) => {
  const deadline = Date.now() + CONVERGE_MS;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
};

type Classified =
  | Readonly<{ user: Address; debt: bigint; rollable: true }>
  | Readonly<{ user: Address; debt: bigint; rollable: false; reason: string }>;

describe.skipIf(!FORK_URL)('fork: rehearsal of the Nov 27 15:00 UTC maturity on Base', () => {
  let anvil: ChildProcess;
  let test: TestClient;
  let rpcUrl: string;
  let snapshot: Hex;
  let offsetMs: number;
  let positions: readonly Classified[];
  const directories: string[] = [];

  const chainNow = () => Date.now() + offsetMs;

  const warpToStart = async () => {
    const { timestamp } = await test.getBlock();
    if (timestamp < START) await test.increaseTime({ seconds: Number(START - timestamp) });
    await test.mine({ blocks: 1 });
    offsetMs = Number((await test.getBlock()).timestamp) * 1_000 - Date.now();
  };

  const configFor = async (privateKey: Hex): Promise<Config> => {
    const stateDirectory = await mkdtemp(join(tmpdir(), 'roller-fork-'));
    directories.push(stateDirectory);
    return loadConfig({
      CHAIN_ID: String(base.id),
      RPC_URL: rpcUrl,
      ROLLING_DEPLOYMENTS: `${DEPLOYMENT}:${CODE_HASH}`,
      ROLLING_BLUE_MARKETS: BLUE_ID,
      ROLLING_LEAD_MINUTES: String(LEAD_MINUTES),
      ROLLING_WARN_MINUTES: '300',
      ROLLING_PAGE_MINUTES: '0',
      ROLLING_MIN_DEBT: '0',
      ROLLER_PRIVATE_KEY: privateKey,
      MAX_FEE_GWEI: '10',
      MAX_SPEND_ETH: '0.5',
      MAX_GAS_LIMIT: '15000000',
      [`FINALITY_${base.id}`]: '2',
      KERNEL_STATE_DIR: stateDirectory,
      KERNEL_ENROLLMENT: 'enrolling',
      JOURNAL_RUN_CAP_BYTES: '1073741824',
      BUILD_REVISION: '0d58dd8e5',
      BUILD_IMAGE_TAG: 'fork',
      HYPERNATIVE_CLIENT_ID: 'unused',
      HYPERNATIVE_CLIENT_SECRET: 'unused',
      HYPERNATIVE_POLICY_ID: '00000000-0000-4000-8000-000000000001',
      INCIDENT_BLOCKLIST: '0x00000000000000000000000000000000000bad01',
      MAINNET_RPC_URL: 'https://unused.example',
    });
  };

  let midnight: Address;
  let located: Pick<CheckedConfig, 'deployments' | 'minDebts'>;

  const debtOf = (user: Address) =>
    test.readContract({
      address: midnight,
      abi: MidnightAbi,
      functionName: 'debt',
      args: [MIDNIGHT_ID, user],
    });

  const rolledBy = async (account: Address, fromBlock: bigint) => {
    const logs = await test.getContractEvents({
      address: DEPLOYMENT,
      abi: BlueFallbackRollingAbi,
      eventName: 'Roll',
      args: { midnightId: MIDNIGHT_ID },
      fromBlock,
      strict: true,
    });
    return new Set(
      logs.filter(({ args }) => isAddressEqual(args.caller, account)).map(({ args }) => args.user),
    );
  };

  const setConfigLogs = (fromBlock: bigint, toBlock: bigint) =>
    test.getContractEvents({
      address: DEPLOYMENT,
      abi: BlueFallbackRollingAbi,
      eventName: 'SetConfig',
      args: { midnightId: MIDNIGHT_ID, blueId: BLUE_ID },
      fromBlock,
      toBlock,
      strict: true,
    });

  type SetConfigArgs = Awaited<ReturnType<typeof setConfigLogs>>[number]['args'];

  const enabledConfigs = async (toBlock: bigint) => {
    const latest = new Map<string, SetConfigArgs | undefined>();
    for (let from = BigInt(DEPLOYMENT_BLOCK); from <= toBlock; from += LOG_CHUNK_BLOCKS) {
      for (const { args } of await setConfigLogs(
        from,
        bigintMin(from + LOG_CHUNK_BLOCKS - 1n, toBlock),
      )) {
        const { enabled, caller: _, ...config } = args;
        latest.set(stringify(config), enabled ? args : undefined);
      }
    }
    return [...latest.values()].filter((args) => args !== undefined);
  };

  /** Classifies by whether a `roll` simulates from a fresh caller, independent of the bot's own logic. */
  const classify = async (config: Config): Promise<Classified[]> => {
    const caller = privateKeyToAccount(generatePrivateKey()).address;
    const [configs, market, blueMarketParams] = await Promise.all([
      enabledConfigs(await test.getBlockNumber()),
      test.readContract({
        address: config.midnight,
        abi: MidnightAbi,
        functionName: 'toMarket',
        args: [MIDNIGHT_ID],
      }),
      test.readContract({
        address: config.blue,
        abi: MorphoAbi,
        functionName: 'idToMarketParams',
        args: [BLUE_ID],
      }),
    ]);
    const users = [...new Set(configs.map(({ user }) => getAddress(user)))];
    const classified: Classified[] = [];
    for (const user of users) {
      const debt = await debtOf(user);
      if (debt === 0n) continue;
      const reverts: string[] = [];
      let rolls = false;
      for (const rolling of configs.filter((args) => isAddressEqual(args.user, user))) {
        const simulated = await tryCatch(
          test.simulateContract({
            account: caller,
            address: DEPLOYMENT,
            abi: ROLL_ABI,
            functionName: 'roll',
            args: [
              market,
              blueMarketParams,
              user,
              rolling.start,
              rolling.end,
              rolling.incentiveAtStart,
              rolling.incentiveAtEnd,
              rolling.minRollableAssets,
              debt,
            ],
          }),
        );
        if (!simulated.error) {
          rolls = true;
          break;
        }
        reverts.push(revertOf(simulated.error));
      }
      classified.push(
        rolls
          ? { user, debt, rollable: true }
          : { user, debt, rollable: false, reason: reverts.join('; ') },
      );
    }
    return classified;
  };

  const rollable = () => positions.filter(({ rollable: yes }) => yes).map(({ user }) => user);

  const runBot = async (
    config: Config,
    until_: (eoa: Address) => Promise<boolean>,
    maxReservations?: number,
  ) => {
    const logger = createLogger('info', { env: {} });
    const bot = await startRollerBot({ ...config, ...located }, logger, {
      now: chainNow,
      maxReservations,
      screen: approveEveryone,
    });
    const mining = setInterval(() => void test.mine({ blocks: 1 }).catch(() => {}), BLOCK_MS);
    try {
      await Promise.race([
        until(() => until_(bot.account), 'the rolls to land'),
        bot.stopped.then(({ outcome, reason }) => {
          throw new Error(`the kernel stopped first: ${outcome}, ${reason}`);
        }),
      ]);
      bot.stop();
      expect(await bot.stopped).toMatchObject({ outcome: 'clean' });
    } finally {
      clearInterval(mining);
      await bot.runner.abandon();
    }
    return bot.account;
  };

  beforeAll(async () => {
    rpcUrl = `http://127.0.0.1:${PORT}`;
    anvil = spawn(
      'anvil',
      [
        '--fork-url',
        FORK_URL!,
        '--fork-block-number',
        String(FORK_BLOCK),
        '--chain-id',
        String(base.id),
        // Midnight is compiled for osaka and uses CLZ (EIP-7939), which anvil's default lacks.
        '--hardfork',
        'osaka',
        '--port',
        String(PORT),
      ],
      { stdio: 'ignore' },
    );
    await waitForRpc(rpcUrl, anvil);
    test = testClientOf(rpcUrl);
    await warpToStart();

    const probe = await configFor(generatePrivateKey());
    midnight = probe.midnight;
    const { deployments, minDebts } = await checkSetup(createDeploylessClient(probe), probe);
    located = { deployments, minDebts };
    expect(located.deployments.map(({ fromBlock }) => fromBlock)).toStrictEqual([
      BigInt(DEPLOYMENT_BLOCK),
    ]);
    positions = await classify(probe);
    console.info(
      'roller rehearsal positions',
      positions.map((position) => ({
        id: positionKey(MIDNIGHT_ID, position.user),
        debt: position.debt.toString(),
        ...(position.rollable ? { expected: 'roll' } : { skipped: position.reason }),
      })),
    );
    snapshot = await test.snapshot();
  }, SETUP_TIMEOUT_MS);

  afterAll(async () => {
    if (anvil && anvil.exitCode === null) {
      const exited = new Promise((resolve) => anvil.once('exit', resolve));
      anvil.kill('SIGTERM');
      await Promise.race([exited, sleep(5_000).then(() => anvil.kill('SIGKILL'))]);
    }
    for (const directory of directories) await rm(directory, { recursive: true, force: true });
  });

  const fund = async (config: Config) => {
    await test.setBalance({
      address: privateKeyToAccount(config.privateKey).address,
      value: parseEther('1'),
    });
  };

  const expectRolled = async (account: Address, fromBlock: bigint) => {
    const rolled = await rolledBy(account, fromBlock);
    for (const user of rollable()) {
      expect(rolled.has(user), `${user} rolled by us`).toBe(true);
      expect(await debtOf(user), `${user} has no Midnight debt left`).toBe(0n);
    }
  };

  it(
    'rolls every rollable opted-in position with debt before maturity',
    async () => {
      expect(rollable().length, 'the fork holds at least one rollable position').toBeGreaterThan(0);
      const config = await configFor(generatePrivateKey());
      await fund(config);
      const fromBlock = await test.getBlockNumber();
      const account = await runBot(config, async (eoa) => {
        const rolled = await rolledBy(eoa, fromBlock);
        return rollable().every((user) => rolled.has(user));
      });
      await expectRolled(account, fromBlock);
    },
    PHASE_TIMEOUT_MS,
  );

  it(
    'converges after a restart with rolls still left once the first roll lands',
    async () => {
      expect(
        rollable().length,
        'one roll in flight leaves debt at the stop only with three or more rollable positions',
      ).toBeGreaterThanOrEqual(3);
      await test.revert({ id: snapshot });
      snapshot = await test.snapshot();
      await warpToStart();
      const config = await configFor(generatePrivateKey());
      await fund(config);
      const fromBlock = await test.getBlockNumber();
      const account = await runBot(
        config,
        async (eoa) => (await rolledBy(eoa, fromBlock)).size > 0,
        1,
      );
      const debts = await Promise.all(rollable().map(debtOf));
      const left = rollable().filter((_, index) => debts[index]! > 0n);
      console.info('roller rehearsal restart', {
        rolledBeforeStop: (await rolledBy(account, fromBlock)).size,
        expected: rollable().length,
        leftAtRestart: left.length,
      });
      expect(left.length, 'positions still hold debt when the bot stops').toBeGreaterThan(0);

      const restartBlock = (await test.getBlockNumber()) + 1n;
      await runBot(
        { ...config, kernel: { ...config.kernel, enrollment: 'enrolled' } },
        async () => {
          const rolled = await rolledBy(account, fromBlock);
          return rollable().every((user) => rolled.has(user));
        },
      );
      expect(
        (await rolledBy(account, restartBlock)).size,
        'the restarted run rolls',
      ).toBeGreaterThan(0);
      await expectRolled(account, fromBlock);
    },
    PHASE_TIMEOUT_MS,
  );
});
