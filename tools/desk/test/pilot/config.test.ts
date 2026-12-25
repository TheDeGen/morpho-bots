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

const none = { takes: [], held: new Map(), damaged: new Set<string>(), now: T0 };

describe('pilotMarkets', () => {
  it('ranks open Markets by what traded, leaving out quiet ones and those about to mature', () => {
    const markets = [market(1, 30), market(2, 60), market(3, 2), market(4, 30), market(5, 200)];
    const takes = [take(1, 10), take(2, 50), take(1, 10), take(3, 900), take(5, 900)];
    expect(pilotMarkets(markets, { ...none, takes }).lending).toEqual([markets[1], markets[0]]);
  });

  it('takes the six busiest', () => {
    const markets = Array.from({ length: 9 }, (_, index) => market(index + 1, 30));
    const takes = markets.map((_, index) => take(index + 1, index + 1));
    const { lending } = pilotMarkets(markets, { ...none, takes });
    expect(lending).toEqual(markets.slice(3).toReversed());
  });
});

it('only resells in any other Market the maker still has loans in', () => {
  const unlisted = { ...market(2, 2), listed: false };
  const markets = [market(1, 30), unlisted, market(3, 40), market(4, 0)];
  const held = new Map([[unlisted.id, 5]]);
  const picked = pilotMarkets(markets, { ...none, takes: [take(1, 10)], held });
  expect(picked).toEqual({ lending: [markets[0]], reselling: [markets[1]] });
});

it('refuses while a loan that matured still has to be redeemed', () => {
  const matured = market(4, -1);
  const held = new Map([[matured.id, 5]]);
  expect(() => pilotMarkets([market(1, 30), matured], { ...none, held })).toThrow('have matured');
});

it('leaves out Markets that lost money to bad debt', () => {
  const markets = [market(1, 30), market(2, 30)];
  const seen = { takes: [take(1, 10), take(2, 10)], damaged: new Set([markets[0]!.id]) };
  expect(pilotMarkets(markets, { ...none, ...seen }).lending).toEqual([markets[1]]);
});

it('leaves out Markets backed by anything but BTC, ETH or USDC', () => {
  const [cbBtc, savUsd] = [
    getAddress('0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf'),
    getAddress(pad('0x5a', { size: 20 })),
  ];
  const markets = [
    { ...market(1, 30), collaterals: [cbBtc] },
    { ...market(2, 30), collaterals: [cbBtc, savUsd] },
  ];
  const { lending } = pilotMarkets(markets, { ...none, takes: [take(1, 10), take(2, 99)] });
  expect(lending).toEqual([markets[0]]);
});

describe('pilotConfig', () => {
  const maker = getAddress(pad('0xc3', { size: 20 }));
  const config = pilotConfig(
    { lending: [market(1, 30), market(2, 60)], reselling: [market(3, 30)] },
    { maker, capital: 1_000, now: T0 },
  );

  it('limits exposure to the capital and the loss to a twentieth of it', () => {
    expect(config).toContain("maximumTotalExposureAssets: '1000000000'");
    expect(config).toContain("minimumEquityAssets: '950000000'");
    expect(config).toContain("targetMarketExposureAssets: '500000000'");
  });

  it('stops lending in each Market a day before it matures', () => {
    const lastDay = new Date((T0 + 29 * DAY) * 1000).toISOString().slice(0, 19);
    expect(config).toContain(`marketId: '${pad(toHex(1))}'\n      sellOnlyFrom: '${lastDay}Z'`);
  });

  it('never lends in a Market it only has loans left in', () => {
    const now = new Date(T0 * 1000).toISOString().slice(0, 19);
    expect(config).toContain(`marketId: '${pad(toHex(3))}'\n      sellOnlyFrom: '${now}Z'`);
  });

  it('names no secret', () => {
    expect(config).not.toMatch(/makerPrivateKey|rpcUrl:/);
  });
});
