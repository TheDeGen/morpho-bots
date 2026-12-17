import type { Address, Hex } from 'viem';

import { until } from '@repo/engine/testing';
import { recordLogs } from '@repo/kit/testing';
import {
  createClient,
  custom,
  decodeFunctionData,
  encodeFunctionResult,
  getAddress,
  numberToHex,
} from 'viem';
import { describe, expect, it, vi } from 'vitest';

import type { ScreenResult } from '../src/screening';

import { SetupMismatchError } from '../src/errors';
import {
  checkSanctionsOracle,
  checkSanctionsOracleAtStart,
  createCachedScreener,
  createScreener,
  isSanctionedOn,
} from '../src/screening';

const USER = getAddress('0x00000000000000000000000000000000000b0b01');
const OTHER = getAddress('0x00000000000000000000000000000000000b0b02');
const LISTED = getAddress('0x00000000000000000000000000000000000bad01');
const POLICY = '00000000-0000-4000-8000-00000000abcd';
const ORACLE = getAddress('0x40C57923924B5c5c5455c48D93317139ADDaC8fb');
const ORACLE_ABI = [
  {
    inputs: [{ name: 'addr', type: 'address' }],
    name: 'isSanctioned',
    outputs: [{ name: '', type: 'bool' }],
    stateMutability: 'view',
    type: 'function',
  },
] as const;

const reputation = (fields: Record<string, unknown> = {}, address: Address = USER) => ({
  data: [
    { address, policyId: POLICY, recommendation: 'Approve', severity: 'N/A', flags: [], ...fields },
  ],
});
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** A screener over a Hypernative that answers `answer` and an oracle that answers `sanctioned`. */
const screener = (
  answer: () => Promise<Response>,
  sanctioned: () => Promise<boolean> = async () => false,
) => {
  const fetch = vi.fn(answer);
  const isSanctioned = vi.fn(sanctioned);
  const screen = createScreener({
    clientId: 'client-id',
    clientSecret: 'client-secret',
    policyId: POLICY,
    blocklist: [LISTED],
    isSanctioned,
    fetch,
  });
  return { screen, fetch, isSanctioned };
};

describe('createScreener', () => {
  it('asks Hypernative under the configured policy, and lets an approval stand without the oracle', async () => {
    const { screen, fetch, isSanctioned } = screener(async () => json(reputation()));
    expect(await screen(USER)).toStrictEqual({ verdict: 'approved', source: 'hypernative' });
    expect(isSanctioned).not.toHaveBeenCalled();
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.hypernative.xyz/screener/reputation');
    expect(init.method).toBe('POST');
    expect(init.redirect).toBe('error');
    expect(init.headers).toStrictEqual({
      'Content-Type': 'application/json',
      'x-client-id': 'client-id',
      'x-client-secret': 'client-secret',
    });
    expect(JSON.parse(init.body as string)).toStrictEqual({
      addresses: [USER],
      screenerPolicyId: POLICY,
    });
  });

  it('blocks a borrower on the incident blocklist before asking either source', async () => {
    const { screen, fetch, isSanctioned } = screener(async () => json(reputation({}, LISTED)));
    expect(await screen(LISTED)).toStrictEqual({ verdict: 'blocked', source: 'blocklist' });
    expect(fetch).not.toHaveBeenCalled();
    expect(isSanctioned).not.toHaveBeenCalled();
  });

  it('matches the policy Hypernative answers under whatever its case', async () => {
    const { screen } = screener(async () => json(reputation({ policyId: POLICY.toUpperCase() })));
    expect(await screen(USER)).toStrictEqual({ verdict: 'approved', source: 'hypernative' });
  });

  it("blocks on Hypernative's denial, however clean the oracle", async () => {
    const { screen, isSanctioned } = screener(async () =>
      json(reputation({ recommendation: 'Deny', severity: 'High' })),
    );
    expect(await screen(USER)).toStrictEqual({ verdict: 'blocked', source: 'hypernative' });
    expect(isSanctioned).not.toHaveBeenCalled();
  });

  it('lets the oracle decide when Hypernative is unavailable: clean approves, sanctioned blocks', async () => {
    const down = async () => json({ error: 'unavailable' }, 503);
    expect(await screener(down, async () => false).screen(USER)).toStrictEqual({
      verdict: 'approved',
      source: 'oracle',
      hypernative: { failure: 'status', status: 503 },
    });
    expect(await screener(down, async () => true).screen(USER)).toStrictEqual({
      verdict: 'blocked',
      source: 'oracle',
      hypernative: { failure: 'status', status: 503 },
    });
  });

  it.each([
    ['a rejected key', async () => json({}, 401), { failure: 'auth', status: 401 }],
    ['a forbidden key', async () => json({}, 403), { failure: 'auth', status: 403 }],
    ['a throttle', async () => json({}, 429), { failure: 'status', status: 429 }],
    [
      'a body that is not JSON',
      async () => new Response('<html>'),
      { failure: 'unreadable', status: 200 },
    ],
    [
      'no entry for the borrower',
      async () => json(reputation({}, OTHER)),
      { failure: 'unreadable', status: 200 },
    ],
    [
      'an unknown recommendation',
      async () => json(reputation({ recommendation: 'Review' })),
      { failure: 'unreadable', status: 200 },
    ],
    [
      'a verdict under another policy',
      async () => json(reputation({ policyId: 'another' })),
      { failure: 'policy', status: 200 },
    ],
    [
      'a verdict naming no policy',
      async () => json(reputation({ policyId: undefined })),
      { failure: 'policy', status: 200 },
    ],
    [
      'a timeout',
      async () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
      { failure: 'timeout' },
    ],
    [
      'a network failure',
      async () => Promise.reject(new TypeError('fetch failed')),
      { failure: 'network' },
    ],
  ])('defers to the oracle on %s', async (_, answer, hypernative) => {
    const { screen, isSanctioned } = screener(answer, async () => true);
    expect(await screen(USER)).toStrictEqual({
      verdict: 'blocked',
      source: 'oracle',
      hypernative,
    });
    expect(isSanctioned).toHaveBeenCalledWith(USER);
  });

  it('gives no verdict when neither source answers', async () => {
    const { screen } = screener(
      async () => json({}, 502),
      async () => Promise.reject(new Error('oracle unreachable')),
    );
    expect(await screen(USER)).toStrictEqual({
      verdict: 'unknown',
      hypernative: { failure: 'status', status: 502 },
      oracle: 'unknown',
    });
  });
});

/** A node answering as Ethereum mainnet, or as `chainId`, with `code` at every address. */
describe('createCachedScreener', () => {
  /** A cache over a screen that answers each call with the next of `results` once released. */
  const held = (...results: ScreenResult[]) => {
    const clock = { at: 0 };
    const releases: (() => void)[] = [];
    const screen = vi.fn(async () => {
      const result = results[screen.mock.calls.length - 1]!;
      await new Promise<void>((resolve) => releases.push(resolve));
      return result;
    });
    const { screen: cached, blocked } = createCachedScreener(screen, {
      now: () => clock.at,
      logger: recordLogs().logger,
    });
    const release = async () => {
      await until(() => releases.length > 0, 'a screen started');
      releases.shift()!();
    };
    return { clock, screen, cached, blocked, release };
  };

  it('reuses a verdict until a minute before its five minutes from its screen start run out', async () => {
    const { clock, screen, cached, blocked, release } = held(
      { verdict: 'blocked', source: 'hypernative' },
      { verdict: 'approved', source: 'hypernative' },
    );
    const first = cached(USER);
    clock.at = 1_000;
    await release();
    expect(await first).toStrictEqual({ verdict: 'blocked', expiry: 300_000 });
    expect(blocked(USER)).toBe(true);
    clock.at = 239_999;
    expect(await cached(USER)).toMatchObject({ verdict: 'blocked' });
    clock.at = 240_000;
    const second = cached(USER);
    await release();
    expect(await second).toMatchObject({ verdict: 'approved' });
    expect(blocked(USER)).toBe(false);
    expect(screen).toHaveBeenCalledTimes(2);
  });

  it('shares one screen among callers asking about the same borrower at once', async () => {
    const { screen, cached, release } = held({ verdict: 'blocked', source: 'hypernative' });
    const answers = Promise.all([cached(USER), cached(USER.toLowerCase() as Address)]);
    await release();
    expect(await answers).toMatchObject([{ verdict: 'blocked' }, { verdict: 'blocked' }]);
    expect(screen).toHaveBeenCalledTimes(1);
  });

  it('never reuses a screen with no verdict', async () => {
    const { screen, cached, release } = held(
      { verdict: 'unknown', hypernative: { failure: 'timeout' }, oracle: 'rpc_failed' },
      { verdict: 'approved', source: 'oracle' },
    );
    const first = cached(USER);
    await release();
    expect(await first).toMatchObject({ verdict: 'unknown' });
    const second = cached(USER);
    await release();
    expect(await second).toMatchObject({ verdict: 'approved' });
    expect(screen).toHaveBeenCalledTimes(2);
  });
});

const node = ({ chainId = 1, code = '0x6080' }: Readonly<{ chainId?: number; code?: string }>) =>
  createClient({
    transport: custom({
      request: async ({ method, params }: { method: string; params?: unknown }) => {
        if (method === 'eth_chainId') return numberToHex(chainId);
        if (method === 'eth_getCode') return code;
        if (method === 'eth_call') {
          const [{ to, data }] = params as [{ to: Address; data: Hex }];
          if (to.toLowerCase() !== ORACLE.toLowerCase()) throw new Error('not the oracle');
          const { args } = decodeFunctionData({ abi: ORACLE_ABI, data });
          return encodeFunctionResult({
            abi: ORACLE_ABI,
            functionName: 'isSanctioned',
            result: args[0] === USER,
          });
        }
        throw new Error(`unexpected ${method}`);
      },
    }),
  });

describe('the sanctions oracle', () => {
  it('reads isSanctioned for the borrower at the mainnet oracle', async () => {
    expect(await isSanctionedOn(node({}))(USER)).toBe(true);
    expect(await isSanctionedOn(node({}))(OTHER)).toBe(false);
  });

  it('starts on Ethereum mainnet with the oracle deployed', async () => {
    await expect(checkSanctionsOracle(node({}))).resolves.toBeUndefined();
  });

  it('reads nothing through an endpoint before it proves to serve the mainnet oracle', async () => {
    await expect(isSanctionedOn(node({ chainId: 8453 }))(USER)).rejects.toThrow(SetupMismatchError);
  });

  it('starts while the endpoint is unreachable, but not on one proven wrong', async () => {
    const { logger } = recordLogs();
    const unreachable = createClient({
      transport: custom({
        request: async () => {
          throw new Error('connection refused');
        },
      }),
    });
    await expect(checkSanctionsOracleAtStart(unreachable, logger)).resolves.toBeUndefined();
    await expect(checkSanctionsOracleAtStart(node({ chainId: 8453 }), logger)).rejects.toThrow(
      SetupMismatchError,
    );
  });

  it('refuses an endpoint for another chain, or one where the oracle holds no code', async () => {
    await expect(checkSanctionsOracle(node({ chainId: 8453 }))).rejects.toThrow(
      new SetupMismatchError('MAINNET_RPC_URL serves chain 8453, not Ethereum mainnet'),
    );
    await expect(checkSanctionsOracle(node({ code: '0x' }))).rejects.toThrow(
      new SetupMismatchError('the sanctions oracle holds no code on Ethereum mainnet'),
    );
  });
});
