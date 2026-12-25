import { describe, expect, it } from 'vitest';

import type { DeskQuote, DeskView, MarketView } from '../src/types';

import { makerTick, priceAt, rateAt, rateTick, tickPrice } from '../src/rates';
import { CONFIGS, deskStrategy, fairRate } from '../src/strategy';
import { DAY, MARKET, T0 } from './fixtures';

const SECONDS = 60 * DAY;
const CONFIG = CONFIGS.demand;
const strategy = deskStrategy(CONFIG);

const marketView = (overrides: Partial<MarketView> = {}): MarketView => ({
  id: MARKET,
  secondsToMaturity: SECONDS,
  tickGranularity: 4,
  position: { units: 0, value: 0 },
  ...overrides,
});

const deskView = (market: MarketView, overrides: Partial<DeskView> = {}): DeskView => ({
  time: T0,
  cash: 10_000,
  equity: 10_000,
  floatingRate: 0.04,
  floatingAverage: 0.04,
  markets: [market],
  ...overrides,
});

const quotes = (market: MarketView, overrides: Partial<DeskView> = {}) => {
  const all = strategy(deskView(market, overrides));
  return { buy: all.find((quote) => quote.makerBuys), sell: all.find((quote) => !quote.makerBuys) };
};

const tickOf = (rate: number, makerBuys: boolean) =>
  makerTick(priceAt(rate, SECONDS), makerBuys, 4);
/** The rate of the price a taker would get, which is what the desk's limits bound. */
const takenAt = (quote: DeskQuote | undefined) =>
  rateAt(tickPrice(rateTick(quote!, SECONDS, 4)), SECONDS);
const fair = fairRate({ floatingRate: 0.04, floatingAverage: 0.04 }, CONFIG, SECONDS);
const minimum = fair + CONFIG.lendingEdge;
const maximumResale = fair - CONFIG.resaleEdge;
const IMPROVEMENT = CONFIG.improvementTicks * 4;

describe('lending', () => {
  it('beats the best rival by its improvement while the rate clears the minimum', () => {
    const bestBidTick = tickOf(0.12, true);
    const { buy } = quotes(marketView({ bestBidTick }));
    expect(rateTick(buy!, SECONDS, 4)).toBe(bestBidTick + IMPROVEMENT);
  });

  it('never lends below the minimum, however low rivals go', () => {
    const { buy } = quotes(marketView({ bestBidTick: tickOf(0.01, true) }));
    expect(takenAt(buy)).toBeGreaterThanOrEqual(minimum - 1e-9);
  });

  it('gives up its edge, and no more, where a whole offer could be redeemed at par', () => {
    const between = tickOf(minimum - CONFIG.lendingEdge / 2, true);
    const redeemable = CONFIG.maximumOffer;
    const covered = quotes(marketView({ bestBidTick: between, redeemable })).buy;
    expect(rateTick(covered!, SECONDS, 4)).toBe(between + IMPROVEMENT);
    const short = quotes(marketView({ bestBidTick: between, redeemable: redeemable - 1 })).buy;
    expect(takenAt(short)).toBeGreaterThanOrEqual(minimum - 1e-9);
    const cheap = quotes(marketView({ bestBidTick: tickOf(0.01, true), redeemable })).buy;
    expect(takenAt(cheap)).toBeGreaterThanOrEqual(fair - 1e-9);
  });

  it('adds what the protocol charges lenders to its minimum', () => {
    const bestBidTick = tickOf(0.01, true);
    const { buy } = quotes(marketView({ bestBidTick, lenderFee: 0.01 }));
    expect(takenAt(buy)).toBeGreaterThanOrEqual(minimum + 0.01 - 1e-9);
  });

  it('asks the uncontested markup when nobody else bids', () => {
    const { buy } = quotes(marketView());
    expect(takenAt(buy)).toBeGreaterThanOrEqual(minimum + CONFIG.uncontestedMarkup);
  });

  it('demands more when floating yields rise', () => {
    const market = marketView({ bestBidTick: tickOf(0.01, true) });
    const high = quotes(market, { floatingRate: 0.08, floatingAverage: 0.08 }).buy!;
    expect(high.rate).toBeGreaterThan(quotes(market).buy!.rate);
  });

  it('stops at the market limit, without cash, and near maturity', () => {
    const full = { units: 10_100, value: 10_000 };
    expect(quotes(marketView({ position: full })).buy).toBeUndefined();
    expect(quotes(marketView(), { cash: 5 }).buy).toBeUndefined();
    expect(quotes(marketView({ secondsToMaturity: 60 })).buy).toBeUndefined();
  });

  it('offers what the fullest Market has room for in all of them, and leaves out one nearly full', () => {
    const sizes = (held: number) => {
      const full = marketView({ position: { units: held, value: held } });
      const markets = [full, marketView({ id: `0x${'22'.repeat(32)}` })];
      const buys = strategy(deskView(full, { cash: 10_000, markets })).filter(
        (one) => one.makerBuys,
      );
      return buys.map((quote) => Math.round(quote.units * tickPrice(rateTick(quote, SECONDS, 4))));
    };
    expect(sizes(3_000)).toEqual([2_000, 2_000]);
    expect(sizes(3_800)).toEqual([5_000]);
  });

  it('does not cross a resting sell offer', () => {
    expect(quotes(marketView({ bestAskTick: tickOf(0.2, false) })).buy).toBeUndefined();
  });
});

describe('demand', () => {
  const bestBidTick = tickOf(0.01, true);
  const lendingRate = (resale?: { perDay: number; rate: number }) =>
    takenAt(quotes(marketView({ bestBidTick, ...(resale ? { resale } : {}) })).buy);

  it('lends more cheaply where loans lately resold well', () => {
    const resold = lendingRate({ perDay: 5_000, rate: 0.02 });
    expect(resold).toBeLessThan(lendingRate());
    expect(resold).toBeGreaterThanOrEqual(minimum - CONFIG.resalePull * (fair - 0.02) - 1e-9);
  });

  it('gives nothing up for demand that is thin, or no cheaper than fair', () => {
    expect(lendingRate({ perDay: 0.01, rate: 0.02 })).toBeCloseTo(lendingRate(), 9);
    expect(lendingRate({ perDay: 5_000, rate: 0.09 })).toBe(lendingRate());
  });

  it('holds out for part of what lenders lately accepted when it resells', () => {
    const position = { units: 1_000, value: 985 };
    const { sell } = quotes(marketView({ position, resale: { perDay: 5_000, rate: 0.02 } }));
    expect(takenAt(sell)).toBeLessThanOrEqual(fair - CONFIG.resalePatience * (fair - 0.02));
  });

  it('prices the baseline as if it had seen none', () => {
    const view = deskView(marketView({ bestBidTick, resale: { perDay: 5_000, rate: 0.02 } }));
    const baseline = deskStrategy(CONFIGS.baseline);
    expect(baseline(view)).toEqual(baseline(deskView(marketView({ bestBidTick }))));
  });
});

describe('fairRate', () => {
  it('expects a move in floating yields to go on', () => {
    const rising = fairRate({ floatingRate: 0.05, floatingAverage: 0.04 }, CONFIG, 0);
    expect(rising).toBeCloseTo(0.05 + CONFIG.trendFollowing * 0.01, 12);
    const before = fairRate({ floatingRate: 0.05, floatingAverage: 0.04 }, CONFIGS.baseline, 0);
    expect(before).toBeCloseTo(0.045, 12);
  });
});

describe('resale', () => {
  const position = { units: 1_000, value: 985 };

  it('offers only what the desk holds', () => {
    expect(quotes(marketView({ position })).sell?.units).toBe(1_000);
    expect(quotes(marketView()).sell).toBeUndefined();
  });

  it('undercuts a dear rival by its improvement', () => {
    const bestAskTick = tickOf(0.01, false);
    const { sell } = quotes(marketView({ position, bestAskTick }));
    expect(rateTick(sell!, SECONDS, 4)).toBe(bestAskTick - IMPROVEMENT);
  });

  it('never gives up more than the resale edge allows', () => {
    const { sell } = quotes(marketView({ position, bestAskTick: tickOf(0.2, false) }));
    expect(takenAt(sell)).toBeLessThanOrEqual(maximumResale);
  });

  it('rests above the best bid', () => {
    const bestBidTick = tickOf(0.005, true);
    const { sell } = quotes(marketView({ position, bestBidTick }));
    expect(rateTick(sell!, SECONDS, 4)).toBe(bestBidTick + 4);
  });
});
