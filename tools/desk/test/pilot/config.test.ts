import type { PublicTake } from '@repo/fixed-income';

import { getAddress, pad, toHex } from 'viem';
import { describe, expect, it } from 'vitest';

import { pilotConfig, pilotMarkets } from '../../src/pilot/config';
import { DAY, marketRecord, T0 } from '../fixtures';

const market = (index: number, days: number) =>
  marketRecord({ id: pad(toHex(index)), maturity: T0 + days * DAY });
const take = (index: number, units: number): PublicTake => ({
  t: T0 - DAY,
  market: pad(toHex(index)),
  makerBuys: true,
  units,
  price: 0.9,
});

describe('pilotMarkets', () => {
  it('ranks open Markets by what traded, leaving out quiet ones and those about to mature', () => {
    const markets = [market(1, 30), market(2, 60), market(3, 2), market(4, 30), market(5, 200)];
    const takes = [take(1, 10), take(2, 50), take(1, 10), take(3, 900), take(5, 900)];
    expect(pilotMarkets(markets, { takes, held: new Map(), now: T0 })).toEqual([
      markets[1],
      markets[0],
    ]);
  });

  it('takes the six busiest', () => {
    const markets = Array.from({ length: 9 }, (_, index) => market(index + 1, 30));
    const takes = markets.map((_, index) => take(index + 1, index + 1));
    const picked = pilotMarkets(markets, { takes, held: new Map(), now: T0 });
    expect(picked).toEqual(markets.slice(3).toReversed());
  });
});

it('keeps every Market the maker still has loans in', () => {
  const markets = [market(1, 30), market(2, 2), market(3, 40), market(4, 0)];
  const held = new Map([markets[1]!, markets[3]!].map(({ id }) => [id, 5]));
  const picked = pilotMarkets(markets, { takes: [take(1, 10)], held, now: T0 });
  expect(picked).toEqual([markets[0], markets[1]]);
});

describe('pilotConfig', () => {
  const maker = getAddress(pad('0xc3', { size: 20 }));
  const config = pilotConfig([market(1, 30), market(2, 60)], { maker, capital: 1_000 });

  it('limits exposure to the capital and the loss to a twentieth of it', () => {
    expect(config).toContain("maximumTotalExposureAssets: '1000000000'");
    expect(config).toContain("minimumEquityAssets: '950000000'");
    expect(config).toContain("targetMarketExposureAssets: '500000000'");
  });

  it('stops lending in each Market a day before it matures', () => {
    const lastDay = new Date((T0 + 29 * DAY) * 1000).toISOString().slice(0, 19);
    expect(config).toContain(`marketId: '${pad(toHex(1))}'\n      sellOnlyFrom: '${lastDay}Z'`);
  });

  it('names no secret', () => {
    expect(config).not.toMatch(/makerPrivateKey|rpcUrl:/);
  });
});
