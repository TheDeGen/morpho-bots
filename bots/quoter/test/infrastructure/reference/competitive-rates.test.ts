import type { MarketRecord } from '@repo/fixed-income';
import type { Address, Hex } from 'viem';

import { TickLib } from '@morpho-org/midnight-sdk';
import { CONFIGS, deskStrategy, makerTick, priceAt, rateTick } from '@repo/fixed-income';
import { getAddress, pad } from 'viem';
import { describe, expect, test } from 'vitest';

import type { CompetitiveReader } from '../../../src/infrastructure/reference/competitive-rates';

import { createCompetitiveRates } from '../../../src/infrastructure/reference/competitive-rates';

const NOW = 1_790_000_000;
const DAY = 86_400;
const HOUR = 3_600;
const SECONDS = 40 * DAY;
const marketId: Hex = pad('0x01');
const maker: Address = getAddress(pad('0xa1', { size: 20 }));
const rival: Address = getAddress(pad('0xb2', { size: 20 }));
const market: MarketRecord = {
  id: marketId,
  maturity: NOW + SECONDS,
  tickGranularity: 4,
  collaterals: [],
  listed: true,
  totalUnits: 1,
};
const tickAt = (rate: number, buy: boolean) => makerTick(priceAt(rate, SECONDS), buy, 4);
const offer = (owner: Address, buy: boolean, rate: number) => ({
  marketId,
  maker: owner,
  buy,
  tick: BigInt(tickAt(rate, buy)),
  units: 500_000_000n,
});
const floating = { floatingRate: 0.045, floatingAverage: 0.045 };

const setUp = (overrides: Partial<CompetitiveReader> = {}) => {
  const clock = { now: NOW };
  const windows: [number, number][] = [];
  const reader: CompetitiveReader = {
    markets: async () => [market],
    takes: async (_markets, from, until) => {
      windows.push([from, until]);
      return [];
    },
    cash: async () => [],
    floating: async () => floating,
    book: async () => [offer(rival, true, 0.08), offer(rival, false, 0.02)],
    credit: async () => new Map(),
    ...overrides,
  };
  const read = createCompetitiveRates({
    maker,
    requoteSeconds: 4 * HOUR,
    reader,
    nowSeconds: () => clock.now,
  });
  return { clock, windows, read: async () => (await read([marketId])).get(marketId)! };
};

/** The tick a ladder signs for a rate: the lowest aligned one priced at or above it. */
const signedTick = (rateBps: bigint) => {
  const periodWad = (rateBps * 10n ** 14n * BigInt(SECONDS)) / 31_536_000n;
  return Number(TickLib.priceToTick(TickLib.rateToPrice(periodWad), 4n));
};

describe('createCompetitiveRates', () => {
  test('signs the very ticks the backtested desk quotes', async () => {
    for (const [bid, ask] of [
      [0.08, 0.02],
      [0.062, 0.031],
      [0.03, 0.09],
    ] as const) {
      const book = async () => [offer(rival, true, bid), offer(rival, false, ask)];
      const { sideRates } = await setUp({ book }).read();
      const quotes = deskStrategy({ ...CONFIGS.demand, maximumMarketShare: 9 })({
        time: NOW,
        cash: 1_000,
        equity: 1_000,
        ...floating,
        markets: [
          {
            id: marketId,
            secondsToMaturity: SECONDS,
            tickGranularity: 4,
            position: { units: 100, value: 100 },
            bestBidTick: tickAt(bid, true),
            bestAskTick: tickAt(ask, false),
          },
        ],
      });
      for (const quote of quotes)
        expect(
          signedTick(quote.makerBuys ? sideRates!.higherRateBps : sideRates!.lowerRateBps),
        ).toBe(rateTick(quote, SECONDS, 4));
      expect(quotes.length).toBeGreaterThan(0);
    }
  });

  test('never undercuts its own offers', async () => {
    const alone = await setUp().read();
    const own = [offer(maker, true, 0.05), offer(maker, false, 0.035)];
    const book = async () => [offer(rival, true, 0.08), offer(rival, false, 0.02), ...own];
    expect((await setUp({ book }).read()).sideRates).toEqual(alone.sideRates);
  });

  test('keeps the sides ordered, with their middle as the rate', async () => {
    const { rateBps, sideRates } = await setUp().read();
    expect(sideRates!.higherRateBps).toBeGreaterThan(sideRates!.lowerRateBps);
    expect(rateBps).toBe((sideRates!.higherRateBps + sideRates!.lowerRateBps) / 2n);
  });

  test('holds its rates until they are due, then reads only the takes it has not seen', async () => {
    const { clock, windows, read } = setUp();
    const first = await read();
    clock.now += 4 * HOUR - 1;
    expect(await read()).toBe(first);
    expect(windows).toEqual([[NOW - 30 - 7 * DAY, NOW - 30]]);
    clock.now += 1;
    expect(await read()).toBe(first);
    await new Promise((resolve) => setImmediate(resolve));
    expect((await read()).observationId).toBe(`competitive:${NOW + 4 * HOUR}`);
    expect(windows[1]).toEqual([NOW - 30, NOW + 4 * HOUR - 30]);
  });

  test('quotes the last good rates for an hour of failures, then rejects', async () => {
    let isDown = false;
    const { clock, read } = setUp({
      floating: async () => {
        if (isDown) throw new Error('down');
        return floating;
      },
    });
    const first = await read();
    isDown = true;
    clock.now += 5 * HOUR;
    expect(await read()).toBe(first);
    clock.now += 1;
    await expect(read()).rejects.toThrow('down');
    isDown = false;
    expect((await read()).observationId).toBe(`competitive:${clock.now}`);
  });

  test('reads no take twice after a read that failed', async () => {
    let failures = 1;
    const { windows, read } = setUp({
      book: async () => {
        failures -= 1;
        if (failures >= 0) throw new Error('down');
        return [];
      },
    });
    await expect(read()).rejects.toThrow('down');
    await read();
    expect(windows).toEqual([windows[0], windows[0]]);
  });

  test('ignores rivals too small to matter', async () => {
    const real = [offer(rival, true, 0.08), offer(rival, false, 0.02)];
    const dust = [
      { ...offer(rival, true, 0.03), units: 1n },
      { ...offer(rival, false, 0.07), units: 9_000_000n },
    ];
    const seen = await setUp({ book: async () => [...real, ...dust] }).read();
    expect(seen.sideRates).toEqual((await setUp({ book: async () => real }).read()).sideRates);
  });

  test('lends closer to fair, but never under it, where a loan can be redeemed at once', async () => {
    const book = async () => [offer(rival, true, 0.03)];
    const cash = async () => [
      { t: NOW - DAY, market: marketId, units: 60_000 },
      { t: NOW - HOUR, market: marketId, units: -50_000 },
    ];
    const alone = await setUp({ book }).read();
    const covered = await setUp({ book, cash }).read();
    expect(covered.sideRates!.higherRateBps).toBeLessThan(alone.sideRates!.higherRateBps);
    expect(covered.sideRates!.higherRateBps).toBeGreaterThanOrEqual(covered.fairRateBps!);
  });

  test('rejects a market the API does not list', async () => {
    await expect(setUp({ markets: async () => [] }).read()).rejects.toThrow();
  });
});
