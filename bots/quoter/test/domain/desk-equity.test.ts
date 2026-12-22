import { describe, expect, test } from 'vitest';

import { deskEquityAssets } from '../../src/domain/desk-equity';

const YEAR = 31_536_000n;
const market = (creditAssets: bigint, overrides = {}) => ({
  cashBalanceAssets: 100n,
  parkedAssets: 300n,
  creditAssets,
  observedTimestamp: 1_000n,
  maturityTimestamp: 1_000n + YEAR,
  ...overrides,
});

describe('deskEquityAssets', () => {
  test('counts cash and parked supply once, and credit at its price', () => {
    expect(
      deskEquityAssets([
        { market: market(1_100n), rateBps: 1_000n },
        { market: market(550n), rateBps: 1_000n },
      ]),
    ).toBe(100n + 300n + 1_000n + 500n);
  });

  test('takes credit at face once matured or without a rate, and nothing as nothing', () => {
    expect(
      deskEquityAssets([{ market: market(1_100n, { maturityTimestamp: 1n }), rateBps: 1_000n }]),
    ).toBe(1_500n);
    expect(deskEquityAssets([{ market: market(1_100n) }])).toBe(1_500n);
    expect(deskEquityAssets([])).toBe(0n);
  });
});
