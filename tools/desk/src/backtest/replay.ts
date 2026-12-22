import type { MarketRecord, PublicTake } from '@repo/fixed-income';
import type { Hex } from 'viem';

import { rateAt } from '@repo/fixed-income';

import type { Dataset } from '../data/types';

import { HistoricalBook } from './book';

/** Takes at or under this rate are transfers between related accounts, not market flow. */
export const MINIMUM_REAL_RATE = 0.002;
/** Marks a moment with no takeable offer; no tick is negative. */
const EMPTY = -1;

type Side = { bid: Int16Array; ask: Int16Array };

/** Everything a backtest reads, prepared once so that many strategies can share it. */
export type Replay = {
  start: number;
  end: number;
  /** Seconds between two observations of the book, which is how often a desk can decide. */
  interval: number;
  markets: readonly MarketRecord[];
  flow: readonly PublicTake[];
  blue: Dataset['blue'];
  badDebt: Dataset['badDebt'];
  /** Every repayment and withdrawal since the venue opened, oldest first. */
  cash: Dataset['cash'];
  /** The best rival ticks seen at `time`, absent where that side was empty. */
  best: (market: Hex, time: number) => { bestBidTick?: number; bestAskTick?: number };
};

/** Takes of public offers at market rates, which any better offer could have won. */
const publicFlow = (dataset: Pick<Dataset, 'markets' | 'trades' | 'offers'>) => {
  const markets = new Map(dataset.markets.map((market) => [market.id, market]));
  const offers = new Map(dataset.offers.map((offer) => [`${offer.group}:${offer.market}`, offer]));
  return dataset.trades.flatMap((trade): PublicTake[] => {
    const offer = offers.get(`${trade.group}:${trade.market}`);
    const market = markets.get(trade.market);
    if (!offer || offer.restricted || !market?.listed) return [];
    if (trade.units <= 0 || trade.t >= market.maturity) return [];
    const price = trade.assets / trade.units;
    if (rateAt(price, market.maturity - trade.t) < MINIMUM_REAL_RATE) return [];
    const { t, makerBuys, units } = trade;
    return [{ t, market: market.id, makerBuys, units, price }];
  });
};

/**
 * Prepares a replay of `start` to `end`.
 * @remarks It covers only Markets that saw public flow, since a quote anywhere else can't fill.
 */
export const prepareReplay = (
  dataset: Dataset,
  period: { start: number; end: number; interval: number; unreplacedLife: number },
): Replay => {
  const { start, end, interval } = period;
  const flow = publicFlow(dataset).filter((take) => take.t >= start && take.t < end);
  const active = new Set(flow.map((take) => take.market));
  const markets = dataset.markets.filter((market) => active.has(market.id));
  const offers = new Map(dataset.offers.map((offer) => [`${offer.group}:${offer.market}`, offer]));
  const book = new HistoricalBook(dataset, period.unreplacedLife);
  const steps = Math.floor((end - start) / interval) + 1;
  const sides = new Map(
    markets.map((market): [Hex, Side] => [
      market.id,
      { bid: new Int16Array(steps).fill(EMPTY), ask: new Int16Array(steps).fill(EMPTY) },
    ]),
  );
  let next = 0;
  for (let step = 0; step < steps; step += 1) {
    const time = start + step * interval;
    for (; next < dataset.trades.length && dataset.trades[next]!.t < time; next += 1) {
      const trade = dataset.trades[next]!;
      const offer = offers.get(`${trade.group}:${trade.market}`);
      if (offer) book.consume(trade, offer.capInAssets);
    }
    book.advance(time);
    for (const market of markets) {
      if (market.maturity <= time) continue;
      const side = sides.get(market.id)!;
      side.bid[step] = book.best(market.id, true) ?? EMPTY;
      side.ask[step] = book.best(market.id, false) ?? EMPTY;
    }
  }
  const best = (market: Hex, time: number) => {
    const side = sides.get(market);
    const step = Math.floor((time - start) / interval);
    const bid = side?.bid[step] ?? EMPTY;
    const ask = side?.ask[step] ?? EMPTY;
    return {
      ...(bid === EMPTY ? {} : { bestBidTick: bid }),
      ...(ask === EMPTY ? {} : { bestAskTick: ask }),
    };
  };
  const { blue, badDebt, cash } = dataset;
  return { start, end, interval, markets, flow, blue, badDebt, cash, best };
};

/** The part of a replay between two times, which shares its book. */
export const windowOf = (replay: Replay, period: { start: number; end: number }): Replay => {
  const { start, end } = period;
  const flow = replay.flow.filter((take) => take.t >= start && take.t < end);
  const markets = replay.markets.filter((market) => market.maturity > start);
  return { ...replay, start, end, flow, markets };
};
