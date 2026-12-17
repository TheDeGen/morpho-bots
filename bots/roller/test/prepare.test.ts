import type { PrepareRequest } from '@repo/controller';

import { LEAK_URL, recordLogs, SECRET } from '@repo/kit/testing';
import { getAddress } from 'viem';
import { describe, expect, it, vi } from 'vitest';

import type { PrepareDeps } from '../src/prepare';
import type { RollPlan } from '../src/roll';

import { createRollPreparer } from '../src/prepare';
import { chainMs } from '../src/roll';
import { lensOut, ROLLING, rollingConfig } from './fixtures';

const USER = getAddress('0x0000000000000000000000000000000000000101');
const CONFIG = rollingConfig();
const EXPIRY = chainMs(CONFIG.end) - 1;

const request = (): PrepareRequest<RollPlan> => {
  const { market, blueMarketParams } = lensOut(CONFIG, { debt: 7n, blockTimestamp: 0n });
  return {
    id: 'request',
    key: 'position',
    task: 'roll',
    seq: 0,
    version: 'v',
    input: { deployment: ROLLING, user: USER, config: CONFIG, market, blueMarketParams, debt: 7n },
  };
};

const screening = (
  screened: Awaited<ReturnType<PrepareDeps['screener']['screen']>>,
  blocked = () => false,
): PrepareDeps['screener'] => ({ screen: async () => screened, blocked });

const preparer = (deps: Partial<PrepareDeps> = {}) =>
  createRollPreparer({
    simulate: async () => ({ status: 'ok' }),
    feesFor: async () => ({
      l1Data: 0n,
      baseFee: 1n,
      gasLimit: 100n,
      firstBid: () => ({ maxFeePerGas: 1n, gas: 100n }),
    }),
    maxSpendWei: 10n ** 15n,
    screener: screening({ verdict: 'approved', expiry: EXPIRY }),
    logger: recordLogs().logger,
    ...deps,
  });

describe('createRollPreparer', () => {
  it('logs a reverted simulation without its reason', async () => {
    const { lines, logger } = recordLogs();
    const feesFor = vi.fn();

    const outcome = await preparer({
      simulate: async () => ({ status: 'revert', reason: `${LEAK_URL} ${SECRET}` }),
      feesFor,
      logger,
    })(request());

    expect(outcome).toStrictEqual({ ok: false, reason: 'reverted', backoff: true });
    expect(feesFor).not.toHaveBeenCalled();
    const logged = JSON.stringify(lines, (_key, value: unknown) =>
      typeof value === 'bigint' ? `${value}` : value,
    );
    const warned = lines.filter(({ level }) => level === 'warn');
    expect(warned.map(({ fields }) => Object.values(fields))).toEqual([
      expect.arrayContaining(['position']),
    ]);
    expect(logged).not.toContain(SECRET);
    expect(logged).not.toContain('rpc.example');
  });

  it("holds an approved roll until its approval's expiry or its config's end, whichever is first", async () => {
    const preparedUntil = async (expiry: number) =>
      preparer({ screener: screening({ verdict: 'approved', expiry }) })(request());
    expect(await preparedUntil(EXPIRY)).toMatchObject({ ok: true, validUntil: EXPIRY });
    expect(await preparedUntil(EXPIRY + 2)).toMatchObject({ ok: true, validUntil: EXPIRY + 1 });
  });

  it.each([
    ['screened_out', { verdict: 'blocked', expiry: Number.MAX_SAFE_INTEGER }],
    ['screening_unknown', { verdict: 'unknown' }],
  ] as const)('backs a borrower off as %s, before simulating', async (reason, screened) => {
    const simulate = vi.fn();
    const outcome = await preparer({ simulate, screener: screening(screened) })(request());
    expect(outcome).toStrictEqual({ ok: false, reason, backoff: true });
    expect(simulate).not.toHaveBeenCalled();
  });

  it('backs a borrower off as screened_out once a fresh screen blocks them while their roll prepares', async () => {
    let blocked = false;
    const outcome = await preparer({
      simulate: async () => {
        blocked = true;
        return { status: 'ok' };
      },
      screener: screening({ verdict: 'approved', expiry: EXPIRY }, () => blocked),
    })(request());
    expect(outcome).toStrictEqual({ ok: false, reason: 'screened_out', backoff: true });
  });
});
