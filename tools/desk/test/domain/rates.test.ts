import { TickLib } from '@morpho-org/midnight-sdk';
import { describe, expect, it } from 'vitest';

import {
  holdingRate,
  makerTick,
  priceAt,
  rateAt,
  rateTick,
  tickPrice,
  YEAR,
} from '../../src/domain/rates';

describe('priceAt and rateAt', () => {
  it('discounts one unit at a simple rate', () => {
    expect(priceAt(0.1, YEAR / 2)).toBeCloseTo(1 / 1.05, 12);
    expect(rateAt(priceAt(0.07, 5_000_000), 5_000_000)).toBeCloseTo(0.07, 12);
  });
});

describe('tickPrice', () => {
  it('matches the SDK at every tick', () => {
    for (let tick = 0; tick <= 6_744; tick += 1)
      expect(tickPrice(tick)).toBe(Number(TickLib.tickToPrice(BigInt(tick))) / 1e18);
  });

  it('rejects a tick outside the range', () => {
    expect(() => tickPrice(6_745)).toThrow(RangeError);
  });
});

describe('makerTick', () => {
  it('never pays more on a buy nor accepts less on a sell', () => {
    for (const price of [0.51, 0.9, 0.987_654, 0.999]) {
      const buy = makerTick(price, true, 4);
      const sell = makerTick(price, false, 4);
      expect(tickPrice(buy)).toBeLessThanOrEqual(price);
      expect(tickPrice(buy + 4)).toBeGreaterThan(price);
      expect(tickPrice(sell)).toBeGreaterThanOrEqual(price);
      expect(tickPrice(sell - 4)).toBeLessThan(price);
    }
  });

  it('keeps a price that is already on an aligned tick', () => {
    const price = tickPrice(4_400);
    expect(makerTick(price, true, 4)).toBe(4_400);
    expect(makerTick(price, false, 4)).toBe(4_400);
  });
});

describe('holdingRate', () => {
  it.each([true, false])('stays on the tick it was made for (buy: %s)', (makerBuys) => {
    const rate = holdingRate({ tick: 4_400, makerBuys }, 5_000_000, 4);
    expect(rateTick({ rate, makerBuys }, 5_000_000, 4)).toBe(4_400);
    expect(rateTick({ rate, makerBuys }, 5_000_000 - 3_600, 4)).toBe(4_400);
  });
});
