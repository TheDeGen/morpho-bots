import type { Logger } from '@repo/kit';
import type { Hex } from 'viem';

import { MidnightAbi } from '@repo/contracts';
import { leaves, LEAK_URL, poisoned, recordLogs, SECRET } from '@repo/kit/testing';
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  encodeErrorResult,
  encodeFunctionResult,
  getAddress,
  HttpRequestError,
  multicall3Abi,
  pad,
  TimeoutError,
  zeroAddress,
} from 'viem';
import { base } from 'viem/chains';
import { describe, expect, it } from 'vitest';

import type { ConfigsDeps, PositionsDeps } from '../src/sources';

import { configIdOf, configKey } from '../src/discovery/configs';
import { MorphoApiError } from '../src/errors';
import { CATCH_UP_SECONDS, reportLeads, reportsDue } from '../src/maturity-reports';
import { readConfigsAt, readMaturities, readPositionsAt } from '../src/sources';
import { HOUR, lensOut, MATURITY, optedIn, rollingConfig, SCHEDULE } from './fixtures';

const MIDNIGHT = getAddress('0xAdedD8ab6dE832766Fedf0FaC4992E5C4D3EA18A');
const DEPLOYMENT = getAddress('0x7bfa8207b818cc0e23a7abdcbe56572fabca831f');
const USER = getAddress('0x0000000000000000000000000000000000000101');
const CREATED: Hex = pad('0x01', { size: 32 });
const UNCREATED: Hex = pad('0x02', { size: 32 });
/** A market anyone could create and name in configs, which the Morpho API does not list. */
const SPAM: Hex = pad('0x03', { size: 32 });
const HEAD = { number: 100, hash: pad('0x64', { size: 32 }) };

const quiet: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

const marketResult = encodeFunctionResult({
  abi: MidnightAbi,
  functionName: 'toMarket',
  result: {
    chainId: 8453n,
    midnight: MIDNIGHT,
    loanToken: zeroAddress,
    collateralParams: [],
    maturity: MATURITY,
    rcfThreshold: 0n,
    enterGate: zeroAddress,
    liquidatorGate: zeroAddress,
  },
});
const notCreated = encodeErrorResult({ abi: MidnightAbi, errorName: 'MarketNotCreated' });

/** A node answering Multicall3 `aggregate3` as Midnight would: `CREATED` and `SPAM` exist. */
const midnightNode = (options: Readonly<{ down?: boolean; otherRevert?: boolean }> = {}) =>
  createPublicClient({
    chain: base,
    transport: custom(
      {
        request: async ({ method, params }: { method: string; params?: unknown }) => {
          if (method !== 'eth_call') throw new Error(`fake node does not serve ${method}`);
          if (options.down) throw new Error('upstream unavailable');
          const [{ data }] = params as [{ data: Hex }];
          const { args } = decodeFunctionData({ abi: multicall3Abi, data });
          const calls = args[0] as readonly { callData: Hex }[];
          return encodeFunctionResult({
            abi: multicall3Abi,
            functionName: 'aggregate3',
            result: calls.map(({ callData }) => {
              const [id] = decodeFunctionData({ abi: MidnightAbi, data: callData }).args as [Hex];
              if (id === CREATED || id === SPAM) return { success: true, returnData: marketResult };
              return { success: false, returnData: options.otherRevert ? '0x' : notCreated };
            }),
          });
        },
      },
      { retryCount: 0 },
    ),
  });

const configOf = (midnightId: Hex) => rollingConfig({ midnightId, start: MATURITY - 3_600n });

const optedInTo = (midnightId: Hex) => optedIn(USER, configOf(midnightId), DEPLOYMENT);

const readAt = (
  client: ReturnType<typeof midnightNode>,
  seconds = MATURITY - 3_600n,
  listed: () => Promise<ReadonlySet<Hex>> = async () => new Set([CREATED, UNCREATED]),
) =>
  readConfigsAt({
    scan: async () => ({
      coverage: 'complete',
      events: 0,
      configs: [optedInTo(CREATED), optedInTo(UNCREATED), optedInTo(SPAM)],
      markets: [CREATED, UNCREATED, SPAM],
      basis: { block: HEAD.number, blockHash: HEAD.hash },
    }),
    maturities: readMaturities(client, MIDNIGHT),
    listed,
    logger: quiet,
  })(HEAD, () => Number(seconds) * 1_000);

describe('readMaturities', () => {
  it('drops only a market Midnight has not created', async () => {
    const maturities = await readMaturities(midnightNode(), MIDNIGHT)([CREATED, UNCREATED], HEAD);
    expect([...maturities]).toStrictEqual([[CREATED, MATURITY]]);
  });
});

describe('readConfigsAt', () => {
  it('keys each created market with its maturity and enabled configs, leaving out an uncreated one', async () => {
    expect(await readAt(midnightNode())).toStrictEqual({
      coverage: 'complete',
      entries: {
        [CREATED]: { midnightId: CREATED, maturity: MATURITY, configs: [optedInTo(CREATED)] },
      },
      basis: { block: HEAD.number, blockHash: HEAD.hash },
    });
  });

  it('keeps an ended market through the report catch-up window, its reports still due, then drops it', async () => {
    const last = await readAt(midnightNode(), MATURITY + CATCH_UP_SECONDS);
    expect(last.coverage === 'complete' && Object.keys(last.entries)).toStrictEqual([CREATED]);
    const markets = last.coverage === 'complete' ? Object.values(last.entries) : [];
    expect(
      reportsDue({
        markets,
        seconds: MATURITY + CATCH_UP_SECONDS - 1n,
        held: new Set(),
        leads: reportLeads(SCHEDULE),
      }).map(({ kind }) => kind),
    ).toStrictEqual(['residual', 'page', 'summary']);
    expect(await readAt(midnightNode(), MATURITY + CATCH_UP_SECONDS + 1n)).toStrictEqual({
      coverage: 'complete',
      entries: {},
      basis: { block: HEAD.number, blockHash: HEAD.hash },
      empty: true,
    });
  });

  it('fails when the maturities read fails in transport, never dropping its markets', async () => {
    expect(await readAt(midnightNode({ down: true }))).toStrictEqual({
      coverage: 'failed',
      reason: 'markets',
    });
  });

  it('fails on a revert that does not say the market is uncreated', async () => {
    expect(await readAt(midnightNode({ otherRevert: true }))).toStrictEqual({
      coverage: 'failed',
      reason: 'markets',
    });
  });

  it('never puts a market the Morpho API does not list in front of the lens', async () => {
    const write = await readAt(midnightNode());
    const entries = write.coverage === 'complete' ? write.entries : {};
    expect(Object.keys(entries)).toStrictEqual([CREATED]);
    const lensed: string[] = [];
    await readPositionsAt({
      lead: HOUR,
      readLens: async (inputs) => {
        lensed.push(...inputs.map(({ config }) => config.midnightId));
        return new Map();
      },
      headTime: async () => MATURITY - 1_800n,
      logger: quiet,
    })(HEAD, () => Number(MATURITY - 1_800n) * 1_000, {
      configs: () => ({
        coverage: { status: 'complete' },
        keys: Object.fromEntries(
          Object.entries(entries).map(([key, value]) => [
            key,
            { status: 'present', value, digest: key, basis: 0 } as const,
          ]),
        ),
      }),
    });
    expect(lensed).toStrictEqual([CREATED]);
    const widened = await readAt(midnightNode(), undefined, async () => new Set([CREATED, SPAM]));
    expect(widened.coverage === 'complete' && Object.keys(widened.entries)).toStrictEqual([
      CREATED,
      SPAM,
    ]);
  });

  it('fails when no listing is fresh enough to scope by', async () => {
    expect(
      await readAt(midnightNode(), undefined, async () => {
        throw new Error('listing stale');
      }),
    ).toStrictEqual({ coverage: 'failed', reason: 'listing' });
  });
});

describe('readPositionsAt', () => {
  it('reads one config of a user who enabled a thousand on one market', async () => {
    const configs = Array.from({ length: 1_000 }, (_, index) =>
      optedIn(
        USER,
        rollingConfig({
          midnightId: CREATED,
          start: MATURITY - 3_600n,
          incentiveAtStart: BigInt(index + 1),
          incentiveAtEnd: BigInt(index + 1),
        }),
        DEPLOYMENT,
      ),
    );
    const lensed: (readonly unknown[])[] = [];
    await readPositionsAt({
      lead: HOUR,
      readLens: async (inputs) => {
        lensed.push(inputs);
        return new Map();
      },
      headTime: async () => MATURITY - 1_800n,
      logger: quiet,
    })(HEAD, () => Number(MATURITY - 1_800n) * 1_000, {
      configs: () => ({
        coverage: { status: 'complete' },
        keys: {
          [CREATED]: {
            status: 'present',
            value: { midnightId: CREATED, maturity: MATURITY, configs },
            digest: CREATED,
            basis: 0,
          },
        },
      }),
    });
    expect(lensed).toStrictEqual([
      [{ deployment: DEPLOYMENT, user: USER, config: configs[0]!.config }],
    ]);
  });
  it('reads a market from its lead before maturity, five minutes early, and no earlier', async () => {
    const position = optedIn(
      USER,
      rollingConfig({ midnightId: CREATED, start: MATURITY - 12n * HOUR }),
      DEPLOYMENT,
    );
    const lensedAt = async (lead: bigint, at: bigint) => {
      let lensed = 0;
      await readPositionsAt({
        lead,
        readLens: async (inputs) => {
          lensed += inputs.length;
          return new Map();
        },
        headTime: async () => at,
        logger: quiet,
      })(HEAD, () => Number(at) * 1_000, {
        configs: () => ({
          coverage: { status: 'complete' },
          keys: {
            [CREATED]: {
              status: 'present',
              value: { midnightId: CREATED, maturity: MATURITY, configs: [position] },
              digest: CREATED,
              basis: 0,
            },
          },
        }),
      });
      return lensed;
    };
    expect(await lensedAt(HOUR, MATURITY - 3n * HOUR)).toBe(0);
    expect(await lensedAt(6n * HOUR, MATURITY - 3n * HOUR)).toBe(1);
    expect(await lensedAt(6n * HOUR, MATURITY - 6n * HOUR - 300n)).toBe(1);
    expect(await lensedAt(6n * HOUR, MATURITY - 6n * HOUR - 301n)).toBe(0);
  });

  it("chooses configs by the head's chain time, not a host clock running ahead", async () => {
    const config = rollingConfig({ midnightId: CREATED, start: MATURITY - 3_600n, end: MATURITY });
    const position = optedIn(USER, config, DEPLOYMENT);
    const lensed: (readonly unknown[])[] = [];
    await readPositionsAt({
      lead: HOUR,
      readLens: async (inputs) => {
        lensed.push(inputs);
        return new Map();
      },
      headTime: async () => MATURITY - 30n,
      logger: quiet,
    })(HEAD, () => Number(MATURITY + 30n) * 1_000, {
      configs: () => ({
        coverage: { status: 'complete' },
        keys: {
          [CREATED]: {
            status: 'present',
            value: { midnightId: CREATED, maturity: MATURITY, configs: [position] },
            digest: CREATED,
            basis: 0,
          },
        },
      }),
    });
    expect(lensed).toStrictEqual([[{ deployment: DEPLOYMENT, user: USER, config }]]);
  });

  it('writes a reading the same at every block while nothing it decides on moves, with the head time in its basis', async () => {
    const position = optedIn(USER, rollingConfig({ midnightId: CREATED }), DEPLOYMENT);
    const read = (at: bigint, blueLiquidity: bigint) =>
      readPositionsAt({
        lead: HOUR,
        readLens: async (inputs) =>
          new Map(
            inputs.map(({ deployment, user, config }) => [
              configKey(deployment, user, configIdOf(config)),
              lensOut(config, { debt: 1n, blockTimestamp: at, blueLiquidity }),
            ]),
          ),
        headTime: async () => at,
        logger: quiet,
      })(HEAD, () => Number(at) * 1_000, {
        configs: () => ({
          coverage: { status: 'complete' },
          keys: {
            [CREATED]: {
              status: 'present',
              value: { midnightId: CREATED, maturity: MATURITY, configs: [position] },
              digest: CREATED,
              basis: 0,
            },
          },
        }),
      });
    const first = await read(MATURITY - 1_800n, 10n ** 18n);
    const second = await read(MATURITY - 1_700n, 10n ** 20n);
    expect(first.coverage === 'complete' && first.basis).toStrictEqual({
      block: HEAD.number,
      blockHash: HEAD.hash,
      timestamp: MATURITY - 1_800n,
    });
    expect(second.coverage === 'complete' && second.entries).toStrictEqual(
      first.coverage === 'complete' && first.entries,
    );
  });

  it('fails a read whose lens rows were taken at another time than its head', async () => {
    const position = optedIn(USER, rollingConfig({ midnightId: CREATED }), DEPLOYMENT);
    const write = await readPositionsAt({
      lead: HOUR,
      readLens: async (inputs) =>
        new Map(
          inputs.map(({ deployment, user, config }) => [
            configKey(deployment, user, configIdOf(config)),
            lensOut(config, { debt: 1n, blockTimestamp: MATURITY - HOUR - 1n }),
          ]),
        ),
      headTime: async () => MATURITY - HOUR,
      logger: quiet,
    })(HEAD, () => Number(MATURITY - HOUR) * 1_000, {
      configs: () => ({
        coverage: { status: 'complete' },
        keys: {
          [CREATED]: {
            status: 'present',
            value: { midnightId: CREATED, maturity: MATURITY, configs: [position] },
            digest: CREATED,
            basis: 0,
          },
        },
      }),
    });
    expect(write).toStrictEqual({ coverage: 'failed', reason: 'head_time' });
  });

  it('expires no later than the config record it rests on, and reads an expired one as unread', async () => {
    const position = optedIn(USER, rollingConfig({ midnightId: CREATED }), DEPLOYMENT);
    const configsExpiry = Number(MATURITY - 1_000n) * 1_000;
    const read = (at: bigint) =>
      readPositionsAt({
        lead: HOUR,
        readLens: async (inputs) =>
          new Map(
            inputs.map(({ deployment, user, config }) => [
              configKey(deployment, user, configIdOf(config)),
              lensOut(config, { debt: 1n, blockTimestamp: at }),
            ]),
          ),
        headTime: async () => at,
        logger: quiet,
      })(HEAD, () => Number(at) * 1_000, {
        configs: () => ({
          coverage: { status: 'complete' },
          keys: {
            [CREATED]: {
              status: 'present',
              value: { midnightId: CREATED, maturity: MATURITY, configs: [position] },
              digest: CREATED,
              basis: 0,
              expiry: configsExpiry,
            },
          },
        }),
      });
    const fresh = await read(MATURITY - 1_800n);
    expect(fresh.coverage === 'complete' && fresh.expiry).toBe(configsExpiry);
    expect(await read(MATURITY - 1_000n)).toStrictEqual({
      coverage: 'unknown',
      reason: 'configs_unread',
    });
  });
});

describe('logging a failed read', () => {
  const failed = () => poisoned(new HttpRequestError({ url: LEAK_URL }));
  const timedOut = () => poisoned(new TimeoutError({ body: {}, url: LEAK_URL }));

  it.each<Readonly<{ step: string; code: string; deps: Partial<ConfigsDeps> }>>([
    {
      step: 'scan',
      code: 'rpc_failed',
      deps: {
        scan: async () => {
          throw failed();
        },
      },
    },
    {
      step: 'scan coverage',
      code: 'rpc_timeout',
      deps: { scan: async () => ({ coverage: 'failed', reason: 'scan', error: timedOut() }) },
    },
    {
      step: 'listing',
      code: 'morpho_api_failed',
      deps: {
        listed: async () => {
          throw poisoned(new MorphoApiError(`refused ${SECRET}`));
        },
      },
    },
    {
      step: 'maturities',
      code: 'rpc_failed',
      deps: {
        maturities: async () => {
          throw failed();
        },
      },
    },
  ])('logs a failed configs $step read by its code alone', async ({ code, deps }) => {
    const { lines, logger } = recordLogs();

    await readConfigsAt({
      scan: async () => ({
        coverage: 'complete',
        events: 0,
        configs: [optedInTo(CREATED)],
        markets: [CREATED],
        basis: { block: HEAD.number, blockHash: HEAD.hash },
      }),
      maturities: async () => new Map([[CREATED, MATURITY]]),
      listed: async () => new Set([CREATED]),
      logger,
      ...deps,
    })(HEAD, () => Number(MATURITY - 3_600n) * 1_000);

    const warnings = lines.filter(({ level }) => level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(leaves(warnings)).toContain(code);
    expect(JSON.stringify(lines)).not.toContain(SECRET);
    expect(JSON.stringify(lines)).not.toContain('rpc.example');
  });

  it.each<Readonly<{ step: string; code: string; deps: Partial<PositionsDeps> }>>([
    {
      step: 'head time',
      code: 'rpc_failed',
      deps: {
        headTime: async () => {
          throw failed();
        },
      },
    },
    {
      step: 'lens',
      code: 'rpc_timeout',
      deps: {
        readLens: async () => {
          throw timedOut();
        },
      },
    },
  ])('logs a failed positions $step read by its code alone', async ({ code, deps }) => {
    const { lines, logger } = recordLogs();

    await readPositionsAt({
      lead: HOUR,
      readLens: async () => new Map(),
      headTime: async () => MATURITY - 1_800n,
      logger,
      ...deps,
    })(HEAD, () => Number(MATURITY - 1_800n) * 1_000, {
      configs: () => ({
        coverage: { status: 'complete' },
        keys: {
          [CREATED]: {
            status: 'present',
            value: { midnightId: CREATED, maturity: MATURITY, configs: [optedInTo(CREATED)] },
            digest: CREATED,
            basis: 0,
          },
        },
      }),
    });

    const warnings = lines.filter(({ level }) => level === 'warn');
    expect(warnings).toHaveLength(1);
    expect(leaves(warnings)).toContain(code);
    expect(JSON.stringify(lines)).not.toContain(SECRET);
    expect(JSON.stringify(lines)).not.toContain('rpc.example');
  });
});
