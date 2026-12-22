import type { DeskQuote, Strategy } from '@repo/fixed-income';

import { priceAt, rateTick, tickPrice } from '@repo/fixed-income';
import { describe, expect, it } from 'vitest';

import { backtest, RIVALS } from '../../src/backtest/engine';
import { floatingAt } from '../../src/backtest/floating';
import { prepareReplay } from '../../src/backtest/replay';
import { dataset, DAY, MARKET, offerRecord, PERIOD, T0, tradeRecord } from '../fixtures';

const rules = { ...RIVALS.passive, capture: { buy: 0.5, sell: 0.5 }, gas: 0 };
const offers = [offerRecord()];
const SECONDS = 60 * DAY - 3_600;
const rivalPrice = tickPrice(rateTick({ rate: 0.08, makerBuys: true }, SECONDS, 4));
const trades = [tradeRecord({ assets: 1_000 * rivalPrice })];

const quote =
  (overrides: Partial<DeskQuote> = {}): Strategy =>
  () => [{ market: MARKET, makerBuys: true, rate: 0.07, units: 5_000, ...overrides }];

const run = (
  strategy: Strategy,
  options: {
    data?: Parameters<typeof dataset>[0];
    rules?: Partial<typeof rules>;
    end?: number;
  } = {},
) =>
  backtest(
    prepareReplay(dataset(options.data ?? { offers, trades }), {
      ...PERIOD,
      end: options.end ?? PERIOD.end,
    }),
    strategy,
    { ...rules, ...options.rules },
  );

describe('fills', () => {
  it('wins its share of a take at its own price when strictly better', () => {
    const price = tickPrice(rateTick({ rate: 0.07, makerBuys: true }, SECONDS, 4));
    expect(run(quote()).portfolio.fills).toEqual([
      {
        t: T0 + 3_600,
        market: MARKET,
        makerBuys: true,
        units: 500,
        assets: 500 * price,
        realized: 0,
      },
    ]);
  });

  it('wins nothing at the same price or a worse one', () => {
    expect(run(quote({ rate: 0.08 })).portfolio.fills).toEqual([]);
    expect(run(quote({ rate: 0.12 })).portfolio.fills).toEqual([]);
  });

  it('wins nothing before its offers could have been published', () => {
    expect(run(quote(), { rules: { latency: 7_200 } }).portfolio.fills).toEqual([]);
  });

  it('never spends more cash than it has', () => {
    const { portfolio } = run(quote(), { rules: { capital: 100 } });
    expect(portfolio.fills).toHaveLength(1);
    expect(portfolio.cash).toBeGreaterThanOrEqual(0);
    expect(portfolio.cash).toBeLessThan(1e-6 + portfolio.interest);
  });

  it('loses the next take while rivals are assumed to have reacted', () => {
    const second = tradeRecord({ t: T0 + 7_200, assets: 1_000 * rivalPrice });
    const data = { offers, trades: [...trades, second] };
    expect(run(quote(), { data }).portfolio.fills).toHaveLength(2);
    const beaten = { rivalReaction: DAY };
    expect(run(quote(), { data, rules: beaten }).portfolio.fills).toHaveLength(1);
  });

  it('wins less of a take the longer rivals have had to answer', () => {
    const answer = { chance: 0.4, medianDelay: 3_540 };
    const response = { buy: answer, sell: answer };
    expect(run(quote(), { rules: { response } }).portfolio.fills[0]?.units).toBeCloseTo(400, 6);
  });

  it('must beat the taken price by more than rivals would answer', () => {
    expect(run(quote(), { rules: { rivalTicks: 3 } }).portfolio.fills).toHaveLength(1);
    expect(run(quote(), { rules: { rivalTicks: 50 } }).portfolio.fills).toEqual([]);
  });

  it('ignores takes of offers the public could not see', () => {
    const hidden = { offers: [offerRecord({ restricted: true })], trades };
    expect(run(quote(), { data: hidden }).portfolio.fills).toEqual([]);
    expect(run(quote(), { data: { trades } }).portfolio.fills).toEqual([]);
  });

  it('never sells a loan it does not hold', () => {
    const data = {
      offers: [offerRecord({ makerBuys: false, rate: 0.03 })],
      trades: [tradeRecord({ makerBuys: false, assets: 1_000 * priceAt(0.03, SECONDS) })],
    };
    expect(run(quote({ makerBuys: false, rate: 0.05 }), { data }).portfolio.fills).toEqual([]);
  });
});

describe('accounting', () => {
  it('earns exactly the benchmark when it never quotes', () => {
    const idle = run(() => [], { data: {} });
    expect(idle.equity).toBeCloseTo(idle.benchmark, 6);
    expect(idle.equity).toBeCloseTo(10_000 * 1.04 ** (10 / 365), 6);
  });

  it('redeems a matured loan at par', () => {
    const { portfolio } = run(quote(), { end: T0 + 61 * DAY });
    expect(portfolio.positions.size).toBe(0);
    expect(portfolio.carry).toBeCloseTo(500 - portfolio.fills[0]!.assets, 6);
  });
});

describe('the information a strategy sees', () => {
  it('holds nothing dated after the decision', () => {
    const later = offerRecord({ created: T0 + 5 * DAY, start: T0 + 5 * DAY, rate: 0.01 });
    const take = tradeRecord({
      t: T0 + 6 * DAY,
      assets: 1_000 * tickPrice(rateTick({ rate: 0.01, makerBuys: true }, 54 * DAY, 4)),
    });
    const seen: { time: number; bid: number | undefined }[] = [];
    run(
      (view) => {
        seen.push({ time: view.time, bid: view.markets[0]?.bestBidTick });
        return [];
      },
      { data: { offers: [later], trades: [take] } },
    );
    expect(seen.filter((item) => item.time < T0 + 5 * DAY && item.bid !== undefined)).toEqual([]);
    expect(seen.at(-1)?.bid).toBeDefined();
  });

  it('remembers no take that comes after the decision', () => {
    const makerBuys = false;
    const sell = offerRecord({ makerBuys, rate: 0.03 });
    const t = T0 + 5 * DAY;
    const assets = 1_000 * priceAt(0.03, 55 * DAY);
    const seen: { time: number; knows: boolean }[] = [];
    run(
      (view) => {
        seen.push({ time: view.time, knows: view.markets[0]?.resale !== undefined });
        return [];
      },
      { data: { offers: [sell], trades: [tradeRecord({ t, makerBuys, assets })] } },
    );
    expect(seen.filter((item) => item.knows).map((item) => item.time)[0]).toBe(t + 300);
    expect(seen.filter((item) => item.time <= t && item.knows)).toEqual([]);
  });

  it('averages only the floating rates already published', () => {
    const blue = [
      { t: T0 - DAY, supplyApy: 0.02 },
      { t: T0, supplyApy: 0.04 },
      { t: T0 + 1, supplyApy: 0.9 },
    ];
    expect(floatingAt(blue, T0, 30)).toEqual({ latest: 0.04, average: 0.03 });
  });
});

describe('early redemption', () => {
  const price = tickPrice(rateTick({ rate: 0.07, makerBuys: true }, SECONDS, 4));
  const repaid = (t: number, units: number) => ({ t, market: MARKET, units });
  const redeemed = (...cash: ReturnType<typeof repaid>[]) =>
    run(quote(), { data: { offers, trades, cash } }).portfolio;

  it('turns a loan into cash at par once borrowers repaid enough', () => {
    const portfolio = redeemed(repaid(T0 - DAY, 9_000), repaid(T0 - 60, -8_000));
    expect(portfolio.redemptionGain).toBeGreaterThan(portfolio.carry);
    expect(portfolio.redemptionGain + portfolio.carry).toBeCloseTo(500 * (1 - price), 9);
    expect(portfolio.positions.size).toBe(0);
  });

  it('redeems no more than was repaid by then', () => {
    expect(redeemed(repaid(T0 - DAY, 200)).position(MARKET).units).toBeCloseTo(300, 9);
    expect(redeemed(repaid(PERIOD.end + 1, 9_000)).redemptionGain).toBe(0);
  });

  it('leaves lenders on record nothing it already withdrew', () => {
    const portfolio = redeemed(
      repaid(T0 - DAY, 200),
      repaid(T0 + 2 * DAY, -200),
      repaid(T0 + 3 * DAY, 250),
    );
    expect(portfolio.position(MARKET).units).toBeCloseTo(250, 9);
  });
});
