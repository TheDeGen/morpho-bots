import type { RpcEndpoint } from '@repo/kit';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Hex } from 'viem';

import { BlueFallbackRollingAbi, MorphoAbi } from '@repo/contracts';
import { rpcEndpoint, rpcEndpoints } from '@repo/kit';
import { LEAK_URL, poisoned, recordLogs, SECRET } from '@repo/kit/testing';
import { createServer } from 'node:http';
import {
  createPublicClient,
  custom,
  decodeFunctionData,
  HttpRequestError,
  encodeFunctionResult,
  getAddress,
  keccak256,
  numberToHex,
  pad,
  toFunctionSelector,
} from 'viem';
import { base } from 'viem/chains';
import { afterEach, describe, expect, it } from 'vitest';

import { checkRpcChains, checkSetup, loadConfig } from '../src/config';
import { InvalidConfigError, SetupMismatchError } from '../src/errors';

const BLUE_ID = '0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836';
const DEPLOYMENT = '0x7bfa8207b818cc0e23a7abdcbe56572fabca831f';
const CODE_HASH = '0x769d0a5a26ce108a5197f691f339bb0a84c2159da23ae0e1df626cfb56f2b847';
const KEY = `0x${'11'.repeat(32)}`;
const MIDNIGHT = getAddress('0xAdedD8ab6dE832766Fedf0FaC4992E5C4D3EA18A');
const BLUE = getAddress('0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb');
const ALICE = getAddress('0x7d33e3565381147a60985107965c88a54fb658ab');
const BOB = getAddress('0x88f6337b0680c3bbb377100ab9dd08443757837b');
const POLICY = '00000000-0000-4000-8000-00000000abcd';
const LISTED = getAddress('0x00000000000000000000000000000000000bad01');
const LISTED_LOWER = '0x00000000000000000000000000000000000bad02';

const ENV = {
  CHAIN_ID: '8453',
  RPC_URL: 'https://base.example',
  ROLLING_DEPLOYMENTS: `${DEPLOYMENT}:${CODE_HASH}`,
  ROLLING_BLUE_MARKETS: BLUE_ID,
  ROLLING_LEAD_MINUTES: '360',
  ROLLING_WARN_MINUTES: '420',
  ROLLING_PAGE_MINUTES: '120',
  ROLLING_MIN_DEBT: '1',
  ROLLER_PRIVATE_KEY: KEY,
  MAX_FEE_GWEI: '1',
  MAX_SPEND_ETH: '0.001',
  MAX_GAS_LIMIT: '2000000',
  FINALITY_8453: 'safe',
  KERNEL_ENROLLMENT: 'enrolling',
  KERNEL_STATE_DIR: '/state',
  BUILD_REVISION: 'abc123',
  BUILD_IMAGE_TAG: 'roller',
  JOURNAL_RUN_CAP_BYTES: '67108864',
  HYPERNATIVE_CLIENT_ID: 'client-id',
  HYPERNATIVE_CLIENT_SECRET: 'client-secret',
  HYPERNATIVE_POLICY_ID: POLICY,
  INCIDENT_BLOCKLIST: `${LISTED},${LISTED_LOWER}`,
  MAINNET_RPC_URL: 'https://mainnet.example',
};
const MAINNET_ENV = { ...ENV, CHAIN_ID: '1', FINALITY_8453: undefined, FINALITY_1: 'finalized' };

type Seen = Readonly<{ headers: IncomingHttpHeaders }>;
const servers: ReturnType<typeof createServer>[] = [];

const serve = async (handle: (request: IncomingMessage, response: ServerResponse) => void) => {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    seen.push({ headers: request.headers });
    handle(request, response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
};

afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

const refuses = (env: Record<string, string | undefined>, message: RegExp) =>
  expect(() => loadConfig(env)).toThrow(
    expect.objectContaining({
      name: InvalidConfigError.name,
      message: expect.stringMatching(message),
    }),
  );

describe('loadConfig', () => {
  it('reads deployments with their code hashes, and lowercases Blue Market ids', () => {
    const config = loadConfig({
      ...ENV,
      ROLLING_BLUE_MARKETS: BLUE_ID.toUpperCase().replace('0X', '0x'),
    });
    expect(config.deployments).toStrictEqual([
      {
        address: '0x7bfA8207B818cc0e23a7aBdCBe56572fAbCa831F',
        codeHash: CODE_HASH,
      },
    ]);
    expect(config.blueMarkets).toStrictEqual([BLUE_ID]);
    expect(config.morphoApiUrl).toBe('https://api.morpho.org');
  });

  it('reads the key and the kernel settings', () => {
    const config = loadConfig(ENV);
    expect(config.privateKey).toBe(KEY);
    expect(config.kernel.maxSpendWei).toBe(10n ** 15n);
  });

  it('binds named Alchemy configuration to the configured chain', () => {
    const config = loadConfig({
      ...ENV,
      RPC_URL: undefined,
      RPC_PROVIDERS: 'alchemy',
      ALCHEMY_API_KEY: 'alchemy-key',
    });

    expect(config.endpoints[0]).toMatchObject({
      chainId: 8453,
      source: { kind: 'alchemy' },
      url: 'https://base-mainnet.g.alchemy.com/v2',
      request: { headers: { Authorization: 'Bearer alchemy-key' } },
    });
  });

  it('refuses to start without a key, a malformed one, or the kernel settings', () => {
    refuses({ ...ENV, ROLLER_PRIVATE_KEY: undefined }, /ROLLER_PRIVATE_KEY/);
    refuses({ ...ENV, ROLLER_PRIVATE_KEY: '0x1234' }, /ROLLER_PRIVATE_KEY/);
    expect(() => loadConfig({ ...ENV, MAX_FEE_GWEI: undefined })).toThrow(/MAX_FEE_GWEI/);
  });

  it('refuses to start without both halves of the Hypernative key or a mainnet RPC', () => {
    refuses({ ...ENV, HYPERNATIVE_CLIENT_ID: undefined }, /HYPERNATIVE_CLIENT_ID/);
    refuses({ ...ENV, HYPERNATIVE_CLIENT_SECRET: ' ' }, /HYPERNATIVE_CLIENT_SECRET/);
    refuses({ ...ENV, MAINNET_RPC_URL: undefined }, /MAINNET_RPC_URL/);
  });

  it('reads the screener policy in lowercase and the blocklist, checksummed or lowercase', () => {
    const { screening } = loadConfig(ENV);
    expect(screening.policyId).toBe(POLICY);
    expect(
      loadConfig({ ...ENV, HYPERNATIVE_POLICY_ID: POLICY.toUpperCase() }).screening.policyId,
    ).toBe(POLICY);
    expect(screening.blocklist).toStrictEqual([LISTED, getAddress(LISTED_LOWER)]);
  });

  it('refuses a missing or malformed policy or blocklist, naming the var and not its value', () => {
    refuses({ ...ENV, HYPERNATIVE_POLICY_ID: undefined }, /HYPERNATIVE_POLICY_ID/);
    refuses(
      { ...ENV, HYPERNATIVE_POLICY_ID: 'policy-secret' },
      /^HYPERNATIVE_POLICY_ID must be a UUID$/,
    );
    refuses({ ...ENV, INCIDENT_BLOCKLIST: undefined }, /INCIDENT_BLOCKLIST/);
    refuses({ ...ENV, INCIDENT_BLOCKLIST: ' ' }, /INCIDENT_BLOCKLIST/);
    refuses({ ...ENV, INCIDENT_BLOCKLIST: `${LISTED},` }, /INCIDENT_BLOCKLIST/);
    const mixedCase = '0x00000000000000000000000000000000000BAd01';
    refuses(
      { ...ENV, INCIDENT_BLOCKLIST: mixedCase },
      /^INCIDENT_BLOCKLIST entry is not a checksummed or lowercase address$/,
    );
  });

  it('refuses a mainnet RPC that is not https, naming the var and not its value', () => {
    refuses(
      { ...ENV, MAINNET_RPC_URL: 'http://mainnet.example/key-secret' },
      /^MAINNET_RPC_URL must be an https URL$/,
    );
    refuses(
      { ...ENV, MAINNET_RPC_URL: 'mainnet.example' },
      /^MAINNET_RPC_URL must be an https URL$/,
    );
  });

  it('refuses a missing, empty or malformed deployment list', () => {
    refuses({ ...ENV, ROLLING_DEPLOYMENTS: undefined }, /ROLLING_DEPLOYMENTS/);
    refuses({ ...ENV, ROLLING_DEPLOYMENTS: ' ' }, /ROLLING_DEPLOYMENTS/);
    refuses({ ...ENV, ROLLING_DEPLOYMENTS: DEPLOYMENT }, /no 32-byte code hash/);
    refuses({ ...ENV, ROLLING_DEPLOYMENTS: `${DEPLOYMENT}:${CODE_HASH},` }, /empty entries/);
    refuses({ ...ENV, ROLLING_DEPLOYMENTS: `0x1234:${CODE_HASH}` }, /not address:codeHash/);
    refuses({ ...ENV, ROLLING_DEPLOYMENTS: `${DEPLOYMENT}:0x1234` }, /no 32-byte code hash/);
    refuses(
      { ...ENV, ROLLING_DEPLOYMENTS: `${DEPLOYMENT}:50830304:${CODE_HASH}` },
      /not address:codeHash/,
    );
    refuses(
      {
        ...ENV,
        ROLLING_DEPLOYMENTS: `${DEPLOYMENT}:${CODE_HASH},${DEPLOYMENT.toUpperCase().replace('0X', '0x')}:${CODE_HASH}`,
      },
      /twice/,
    );
  });

  it('refuses a missing, malformed or repeated Blue Market', () => {
    refuses({ ...ENV, ROLLING_BLUE_MARKETS: undefined }, /ROLLING_BLUE_MARKETS/);
    refuses({ ...ENV, ROLLING_BLUE_MARKETS: '0x1234' }, /32-byte id/);
    refuses({ ...ENV, ROLLING_BLUE_MARKETS: `${BLUE_ID},${BLUE_ID}` }, /twice/);
  });

  it("reads mainnet's Midnight, Blue, finality and block-denominated backoff", () => {
    const config = loadConfig(MAINNET_ENV);
    expect(config.chain.id).toBe(1);
    expect(config.midnight).toBe('0x471686c42792F93528B000beF54bC10E3aa2045f');
    expect(config.blue).toBe(BLUE);
    expect(config.kernel.finality).toBe('finalized');
    expect(config.backoff).toStrictEqual({ baseBlocks: 1, maxBlocks: 6 });
    expect(loadConfig(ENV).backoff).toStrictEqual({ baseBlocks: 20, maxBlocks: 320 });
  });

  it("refuses mainnet without its own chain's finality", () => {
    expect(() => loadConfig({ ...ENV, CHAIN_ID: '1' })).toThrow(/FINALITY_1/);
  });

  it('reads every borrower when ROLLING_BORROWERS is unset, and checksums and dedupes the listed ones', () => {
    expect(loadConfig(ENV).borrowers).toBeUndefined();
    expect(
      loadConfig({
        ...ENV,
        ROLLING_BORROWERS: ` ${ALICE.toLowerCase()}, ${BOB},${ALICE}`,
      }).borrowers,
    ).toStrictEqual([ALICE, BOB]);
  });

  it('refuses an empty, malformed or miscased borrower list', () => {
    refuses({ ...ENV, ROLLING_BORROWERS: '' }, /names no borrower/);
    refuses({ ...ENV, ROLLING_BORROWERS: ' ' }, /names no borrower/);
    refuses({ ...ENV, ROLLING_BORROWERS: `${ALICE},` }, /empty entries/);
    refuses({ ...ENV, ROLLING_BORROWERS: '0x1234' }, /not a checksummed or lowercase address/);
    refuses(
      { ...ENV, ROLLING_BORROWERS: ALICE.replace('fb', 'FB') },
      /not a checksummed or lowercase address/,
    );
  });

  it('reads the schedule in minutes before maturity, as seconds', () => {
    expect(loadConfig(ENV).schedule).toStrictEqual({
      leadSeconds: 21_600,
      warnSeconds: 25_200,
      pageSeconds: 7_200,
    });
    expect(loadConfig({ ...ENV, ROLLING_PAGE_MINUTES: '0' }).schedule.pageSeconds).toBe(0);
  });

  it('refuses a missing, malformed, out-of-bounds or out-of-order schedule', () => {
    refuses({ ...ENV, ROLLING_LEAD_MINUTES: undefined }, /ROLLING_LEAD_MINUTES/);
    refuses({ ...ENV, ROLLING_WARN_MINUTES: '7h' }, /ROLLING_WARN_MINUTES must be a whole number/);
    refuses({ ...ENV, ROLLING_PAGE_MINUTES: '-1' }, /ROLLING_PAGE_MINUTES must be a whole number/);
    refuses({ ...ENV, ROLLING_WARN_MINUTES: '1441' }, /ROLLING_WARN_MINUTES must be at most 1440/);
    refuses({ ...ENV, ROLLING_PAGE_MINUTES: '360' }, /ROLLING_PAGE_MINUTES must be below/);
    refuses({ ...ENV, ROLLING_LEAD_MINUTES: '0', ROLLING_PAGE_MINUTES: '0' }, /must be below/);
    refuses({ ...ENV, ROLLING_WARN_MINUTES: '360' }, /ROLLING_WARN_MINUTES must be above/);
  });

  it('refuses a missing or malformed floor', () => {
    refuses({ ...ENV, ROLLING_MIN_DEBT: undefined }, /ROLLING_MIN_DEBT/);
    for (const minDebt of ['-1', '1e6', '1.', '.5', '1,5', '0x10'])
      refuses({ ...ENV, ROLLING_MIN_DEBT: minDebt }, /ROLLING_MIN_DEBT must be a decimal number/);
  });

  it('refuses another chain, no RPC, and a plain-http API', () => {
    refuses({ ...ENV, CHAIN_ID: '10' }, /Unsupported CHAIN_ID 10; supported chain ids: 1, 8453/);
    refuses({ ...ENV, RPC_URL: undefined }, /RPC_URL/);
    refuses({ ...ENV, MORPHO_API_URL: 'http://api.morpho.org' }, /https/);
  });
});

const RUNTIME: Hex = '0x6080604052';

const TIP = 1_000_000;
const DEPLOYED_AT = 765_432;

const SIX_DECIMALS = pad('0x01', { size: 20 });
const EIGHTEEN_DECIMALS = pad('0x02', { size: 20 });
const SECOND_BLUE_ID = pad('0x02', { size: 32 });
const THIRD_BLUE_ID = pad('0x03', { size: 32 });
/** What each Blue Market lends: the first and third share a token. */
const LOAN_TOKENS: Readonly<Record<Hex, Hex>> = {
  [BLUE_ID]: SIX_DECIMALS,
  [SECOND_BLUE_ID]: EIGHTEEN_DECIMALS,
  [THIRD_BLUE_ID]: SIX_DECIMALS,
};

/**
 * A node serving `RUNTIME` at the deployment from block `DEPLOYED_AT`, built for this chain's
 * Midnight and Blue, whose Blue Markets lend {@link LOAN_TOKENS} with `decimals` as a raw word, and
 * revert it for a token missing there; it records each token asked. Without `archive` it refuses
 * `getCode` below the tip.
 */
const deploymentNode = ({
  archive = true,
  decimals = { [SIX_DECIMALS]: 6, [EIGHTEEN_DECIMALS]: 18 },
  asked = [],
}: Readonly<{ archive?: boolean; decimals?: Readonly<Record<Hex, number>>; asked?: Hex[] }> = {}) =>
  createPublicClient({
    chain: base,
    transport: custom(
      {
        request: async ({ method, params }: { method: string; params?: unknown }) => {
          if (method === 'eth_blockNumber') return numberToHex(TIP);
          if (method === 'eth_getCode') {
            const [, tag] = params as [Hex, string];
            const block = tag === 'latest' ? TIP : Number(BigInt(tag));
            if (!archive && block < TIP) throw new Error('missing trie node');
            return block >= DEPLOYED_AT ? RUNTIME : '0x';
          }
          if (method !== 'eth_call') throw new Error(`fake node does not serve ${method}`);
          const [{ to, data }] = params as [{ to: Hex; data: Hex }];
          if (data.startsWith(toFunctionSelector('function MIDNIGHT()')))
            return encodeFunctionResult({
              abi: BlueFallbackRollingAbi,
              functionName: 'MIDNIGHT',
              result: MIDNIGHT,
            });
          if (data.startsWith(toFunctionSelector('function BLUE()')))
            return encodeFunctionResult({
              abi: BlueFallbackRollingAbi,
              functionName: 'BLUE',
              result: BLUE,
            });
          if (data.startsWith(toFunctionSelector('function decimals()'))) {
            const token = to.toLowerCase() as Hex;
            asked.push(token);
            const answer = decimals[token];
            if (answer === undefined) throw new Error('execution reverted');
            return numberToHex(answer, { size: 32 });
          }
          const { args } = decodeFunctionData({ abi: MorphoAbi, data });
          const token = LOAN_TOKENS[args[0] as Hex] ?? SIX_DECIMALS;
          return encodeFunctionResult({
            abi: MorphoAbi,
            functionName: 'idToMarketParams',
            result: {
              loanToken: token,
              collateralToken: token,
              oracle: token,
              irm: token,
              lltv: 1n,
            },
          });
        },
      },
      { retryCount: 0 },
    ),
  });

describe('checkSetup', () => {
  const setup = (codeHash: Hex) => ({
    ...loadConfig(ENV),
    deployments: [{ address: getAddress(DEPLOYMENT), codeHash }],
  });

  it("locates the block where a matching deployment's code appeared", async () => {
    const checked = await checkSetup(deploymentNode(), setup(keccak256(RUNTIME)));
    expect(checked.deployments).toStrictEqual([
      {
        address: getAddress(DEPLOYMENT),
        codeHash: keccak256(RUNTIME),
        fromBlock: BigInt(DEPLOYED_AT),
      },
    ]);
  });

  it("converts the floor into each Blue Market loan token's units, reading each token once", async () => {
    const asked: Hex[] = [];
    const checked = await checkSetup(deploymentNode({ asked }), {
      ...setup(keccak256(RUNTIME)),
      blueMarkets: [BLUE_ID, SECOND_BLUE_ID, THIRD_BLUE_ID],
      minDebt: '1.5000000',
    });
    expect(checked.minDebts).toStrictEqual([
      { loanToken: getAddress(SIX_DECIMALS), assets: 1_500_000n },
      { loanToken: getAddress(EIGHTEEN_DECIMALS), assets: 1_500_000_000_000_000_000n },
    ]);
    expect(asked).toStrictEqual([SIX_DECIMALS, EIGHTEEN_DECIMALS]);
  });

  it('reads no loan token for a zero floor', async () => {
    const asked: Hex[] = [];
    const checked = await checkSetup(deploymentNode({ asked, decimals: {} }), {
      ...setup(keccak256(RUNTIME)),
      minDebt: '0.00',
    });
    expect(checked.minDebts).toStrictEqual([{ loanToken: getAddress(SIX_DECIMALS), assets: 0n }]);
    expect(asked).toStrictEqual([]);
  });

  it('refuses a floor finer than the loan token or above any Midnight debt', async () => {
    for (const [minDebt, message] of [
      ['0.0000001', /ROLLING_MIN_DEBT has more decimals/],
      ['0.00000010', /ROLLING_MIN_DEBT has more decimals/],
      [`1${'0'.repeat(33)}`, /ROLLING_MIN_DEBT is above any Midnight debt/],
    ] as const)
      await expect(
        checkSetup(deploymentNode(), { ...setup(keccak256(RUNTIME)), minDebt }),
      ).rejects.toThrow(
        expect.objectContaining({
          name: InvalidConfigError.name,
          message: expect.stringMatching(message),
        }),
      );
  });

  it('refuses a loan token whose decimals do not read or do not fit a uint8', async () => {
    const floored = { ...setup(keccak256(RUNTIME)), minDebt: '1' };
    await expect(checkSetup(deploymentNode({ decimals: {} }), floored)).rejects.toThrow();
    await expect(
      checkSetup(deploymentNode({ decimals: { [SIX_DECIMALS]: 256 } }), floored),
    ).rejects.toThrow(
      expect.objectContaining({
        name: SetupMismatchError.name,
        message: expect.stringMatching(/reports 256 decimals/),
      }),
    );
  });

  it('refuses to start when the deployment block cannot be found', async () => {
    await expect(
      checkSetup(deploymentNode({ archive: false }), setup(keccak256(RUNTIME))),
    ).rejects.toThrow(/missing trie node/);
  });

  it("refuses on mainnet a deployment that rolls out of Base's Midnight", async () => {
    const mainnet = {
      ...loadConfig(MAINNET_ENV),
      deployments: [{ address: getAddress(DEPLOYMENT), codeHash: keccak256(RUNTIME) }],
    };
    await expect(checkSetup(deploymentNode(), mainnet)).rejects.toThrow(
      expect.objectContaining({
        name: SetupMismatchError.name,
        message: expect.stringMatching(/another Midnight/),
      }),
    );
  });

  it('refuses a deployment whose runtime code does not match its pinned hash', async () => {
    await expect(checkSetup(deploymentNode(), setup(CODE_HASH))).rejects.toThrow(
      expect.objectContaining({
        name: SetupMismatchError.name,
        message: expect.stringMatching(/other code/),
      }),
    );
  });
});

const servingChain = (chainId: number | undefined) =>
  createPublicClient({
    transport: custom(
      {
        request: async ({ method }: { method: string }) => {
          if (chainId === undefined)
            throw poisoned(new HttpRequestError({ url: LEAK_URL, details: `refused ${SECRET}` }));
          if (method === 'eth_chainId') return numberToHex(chainId);
          throw new Error(`fake node does not serve ${method}`);
        },
      },
      { retryCount: 0 },
    ),
  });

describe('checkRpcChains', () => {
  const FALLBACK = LEAK_URL;
  const { logger } = recordLogs();
  const nodes =
    (primary: number | undefined, fallback: number | undefined) => (endpoint: RpcEndpoint) =>
      servingChain(endpoint.url === FALLBACK ? fallback : primary);
  const baseConfig = loadConfig(MAINNET_ENV);
  const config = {
    ...baseConfig,
    endpoints: rpcEndpoints(baseConfig.chain, baseConfig.endpoints[0].url, FALLBACK),
  };

  it('keeps endpoints that serve CHAIN_ID, and checks no fallback when none is set', async () => {
    await expect(checkRpcChains(config, logger, nodes(1, 1))).resolves.toStrictEqual(config);
    const single = {
      ...config,
      endpoints: rpcEndpoints(config.chain, config.endpoints[0].url),
    };
    await expect(checkRpcChains(single, logger, nodes(1, 8453))).resolves.toStrictEqual(single);
  });

  it('passes named authentication to the startup chain probe', async () => {
    const named = loadConfig({
      ...ENV,
      RPC_URL: undefined,
      RPC_PROVIDERS: 'alchemy',
      ALCHEMY_API_KEY: 'alchemy-key',
    });
    let observed: RpcEndpoint | undefined;

    await checkRpcChains(named, logger, (endpoint) => {
      observed = endpoint;
      return servingChain(8453);
    });

    expect(observed?.request?.headers).toEqual({ Authorization: 'Bearer alchemy-key' });
  });

  it.each([
    {
      providers: 'alchemy',
      wrongProvider: 'alchemy',
      label: 'primary:alchemy',
    },
    {
      providers: 'alchemy,erpc',
      wrongProvider: 'erpc',
      label: 'fallback:erpc',
    },
  ])(
    'labels a named $label chain mismatch without its URL or credential',
    async ({ providers, wrongProvider, label }) => {
      const named = loadConfig({
        ...ENV,
        RPC_URL: undefined,
        RPC_PROVIDERS: providers,
        ALCHEMY_API_KEY: 'alchemy-key',
        ERPC_BASE_URL: 'https://bots-rpc.example',
        ERPC_POOL: 'realtime',
        ERPC_SECRET: 'erpc-secret',
      });
      const { lines, logger } = recordLogs();
      const failure = await checkRpcChains(named, logger, (endpoint) =>
        servingChain(endpoint.source.kind === wrongProvider ? 1 : 8453),
      ).catch((error: unknown) => error);

      expect(failure).toEqual(
        expect.objectContaining({
          name: SetupMismatchError.name,
          message: `${label} serves chain 1, not CHAIN_ID 8453`,
        }),
      );
      const reported = `${String(failure)} ${JSON.stringify(lines)}`;
      expect(reported).not.toContain('alchemy-key');
      expect(reported).not.toContain('erpc-secret');
      expect(reported).not.toContain('bots-rpc.example');
    },
  );

  it('never forwards startup probe authentication across an origin redirect', async () => {
    const secret = 'rpc-secret';
    const destination = await serve((_, response) =>
      response.end('{"jsonrpc":"2.0","id":1,"result":"0x1"}'),
    );
    const source = await serve((_, response) => {
      response.statusCode = 307;
      response.setHeader('location', destination.url);
      response.end();
    });
    const redirected = {
      ...baseConfig,
      endpoints: [
        rpcEndpoint(baseConfig.chain, source.url, {
          request: { headers: { 'X-ERPC-Secret-Token': secret } },
        }),
      ] as const,
    };

    await expect(checkRpcChains(redirected, logger)).rejects.toThrow();
    expect(source.seen.length).toBeGreaterThan(0);
    expect(source.seen.every(({ headers }) => headers['x-erpc-secret-token'] === secret)).toBe(
      true,
    );
    expect(destination.seen).toStrictEqual([]);
  });

  it('leaves a fallback that does not answer out of the run, logging no URL', async () => {
    const { lines, logger } = recordLogs();
    await expect(checkRpcChains(config, logger, nodes(1, undefined))).resolves.toStrictEqual({
      ...config,
      endpoints: rpcEndpoints(config.chain, config.endpoints[0].url),
    });
    expect(JSON.stringify(lines)).not.toContain(SECRET);
  });

  it('refuses to start when the primary, the only endpoint that broadcasts, does not answer', async () => {
    await expect(checkRpcChains(config, logger, nodes(undefined, 1))).rejects.toBeInstanceOf(
      HttpRequestError,
    );
  });

  it('refuses a primary or a fallback on another chain, naming its env var but not its URL', async () => {
    for (const [connect, name] of [
      [nodes(8453, 1), 'RPC_URL'],
      [nodes(1, 8453), 'RPC_URL_FALLBACK'],
    ] as const) {
      const { lines, logger } = recordLogs();
      await expect(checkRpcChains(config, logger, connect)).rejects.toThrow(
        expect.objectContaining({
          name: SetupMismatchError.name,
          message: `${name} serves chain 8453, not CHAIN_ID 1`,
        }),
      );
      expect(JSON.stringify(lines)).not.toContain(SECRET);
    }
  });
});
