import type { MarketRecord, TradeRecord } from '@repo/fixed-income';
import type { Address, Hex } from 'viem';

import { MINIMUM_LISTED, rateAt, tickPrice } from '@repo/fixed-income';

import type { Dataset } from '../data/types';
import type { LiveOffer } from './offers';

import { HistoricalBook } from './book';
import { countUpTo, offerRate, sideKey, withEnds } from './offers';
import { MINIMUM_REAL_RATE } from './replay';

const HOUR = 3_600;
/** A maker is proven live between two fills of its own on one side no further apart than this. */
const PROOF_SECONDS = HOUR;
/** Offers this close to the taken rate tie with it, since a price tick is wider. */
const TIE = 0.0015;
/** How far ahead a rival's answer is looked for. */
const ANSWER_SECONDS = 4 * HOUR;
/** Improvements outside this range are noise, or mistakes nobody would answer. */
const IMPROVEMENT = { least: 0.0005, most: 0.01 };

/** Dollars that went to the best offer proven live, and dollars that passed it by. */
type Capture = { won: number; missed: number };

/** What followed when a maker's best offer was beaten, and in the hours before it was. */
type Response = {
  /** Times the maker was beaten, and how many of them it answered with as good a price. */
  beaten: number;
  answered: number;
  /** The same makers and moves, looked for over the period that ended when each was beaten. */
  controls: number;
  movedAnyway: number;
  /** Half of the answers came within this many seconds. */
  medianDelay: number;
};

type Context = {
  markets: ReadonlyMap<Hex, MarketRecord>;
  sides: ReadonlyMap<string, readonly LiveOffer[]>;
  fills: ReadonlyMap<string, readonly number[]>;
};

const makerSide = (maker: Address, side: string) => `${maker}:${side}`;

const contextOf = (dataset: Dataset, unreplacedLife: number): Context => {
  const offers = withEnds(dataset, unreplacedLife)
    .filter((offer) => !offer.restricted)
    .toSorted((left, right) => left.created - right.created);
  const fills = new Map<string, number[]>();
  for (const trade of dataset.trades) {
    const key = makerSide(trade.maker, sideKey(trade.market, trade.makerBuys));
    const known = fills.get(key);
    if (known) known.push(trade.t);
    else fills.set(key, [trade.t]);
  }
  return {
    markets: new Map(dataset.markets.map((market) => [market.id, market])),
    sides: Map.groupBy(offers, (offer) => sideKey(offer.market, offer.makerBuys)),
    fills,
  };
};

const isProvenLive = (context: Context, offer: LiveOffer, time: number) => {
  const times = context.fills.get(makerSide(offer.maker, sideKey(offer.market, offer.makerBuys)));
  if (!times) return false;
  const next = times[countUpTo(times, time)];
  const last = times[countUpTo(times, time - 1) - 1];
  return (
    next !== undefined &&
    last !== undefined &&
    next - time <= PROOF_SECONDS &&
    time - last <= PROOF_SECONDS
  );
};

/** How much better for a taker `rate` is than `than`. */
const advantage = (makerBuys: boolean, rate: number, than: number) =>
  makerBuys ? than - rate : rate - than;

/** The capacity of the best live rival that a take passed over, if any. */
const passedOver = (
  context: Context,
  trade: TradeRecord,
  taken: { rate: number; used: ReadonlyMap<Hex, number> },
) => {
  const { maturity } = context.markets.get(trade.market)!;
  let best: { offer: LiveOffer; rate: number; left: number } | undefined;
  for (const offer of context.sides.get(sideKey(trade.market, trade.makerBuys)) ?? []) {
    if (offer.created >= trade.t) break;
    if (offer.end <= trade.t || offer.start >= trade.t || offer.maker === trade.maker) continue;
    const rate = offerRate(offer, maturity - offer.created);
    if (advantage(trade.makerBuys, rate, taken.rate) < TIE) continue;
    if (best && advantage(trade.makerBuys, rate, best.rate) <= 0) continue;
    const left = offer.cap - (taken.used.get(offer.group) ?? 0);
    if (left >= MINIMUM_LISTED && isProvenLive(context, offer, trade.t))
      best = { offer, rate, left };
  }
  return best;
};

/**
 * Measures how much flow the best offer wins, among makers proven able to fill at that moment.
 * @returns The dollars won and missed on each side, and by each maker on it.
 */
export const measureCapture = (dataset: Dataset, unreplacedLife = HOUR) => {
  const context = contextOf(dataset, unreplacedLife);
  const offers = new Map(dataset.offers.map((offer) => [`${offer.group}:${offer.market}`, offer]));
  const used = new Map<Hex, number>();
  const sides = { buy: { won: 0, missed: 0 }, sell: { won: 0, missed: 0 } };
  const makers = new Map<string, Capture>();
  const add = (trade: TradeRecord, maker: Address, amount: Partial<Capture>) => {
    const side = trade.makerBuys ? 'buy' : 'sell';
    const known = makers.get(`${maker}:${side}`) ?? { won: 0, missed: 0 };
    for (const total of [sides[side], known]) {
      total.won += amount.won ?? 0;
      total.missed += amount.missed ?? 0;
    }
    makers.set(`${maker}:${side}`, known);
  };
  for (const trade of dataset.trades) {
    const offer = offers.get(`${trade.group}:${trade.market}`);
    const market = context.markets.get(trade.market)!;
    used.set(trade.group, (used.get(trade.group) ?? 0) + trade.units);
    const seconds = market.maturity - trade.t;
    if (!offer || offer.restricted || !market.listed || seconds <= 0 || trade.units <= 0) continue;
    const rate = rateAt(trade.assets / trade.units, seconds);
    if (rate < MINIMUM_REAL_RATE) continue;
    const better = passedOver(context, trade, { rate, used });
    const missed = better ? Math.min(trade.assets, better.left) : 0;
    if (better) add(trade, better.offer.maker, { missed });
    add(trade, trade.maker, { won: trade.assets - missed });
  }
  return { ...sides, makers };
};

type Quoted = { created: number; rate: number; maker: Address; cap: number };
type Beaten = { quotes: readonly Quoted[]; market: MarketRecord; index: number; time: number };
type Watch = { makerBuys: boolean; time: number; level: number; maker: Address };

/** Seconds until `maker` quotes at least as well as `level`, within the horizon. */
const answerDelay = (quotes: readonly Quoted[], from: number, watch: Watch) => {
  for (let index = from; index < quotes.length; index += 1) {
    const quote = quotes[index]!;
    const delay = quote.created - watch.time;
    if (delay > ANSWER_SECONDS) return undefined;
    if (delay <= 0 || quote.maker !== watch.maker) continue;
    if (advantage(watch.makerBuys, quote.rate, watch.level) >= 0) return delay;
  }
  return undefined;
};

/** Every publication on one side of every Market, oldest first. */
const publicationsOf = (context: Context, makerBuys: boolean) =>
  [...context.sides.values()]
    .filter((offers) => offers[0]!.makerBuys === makerBuys)
    .flatMap((offers): Beaten[] => {
      const market = context.markets.get(offers[0]!.market);
      if (!market) return [];
      const quotes = offers.map((offer) => ({
        created: offer.created,
        maker: offer.maker,
        cap: offer.cap,
        rate: offerRate(offer, market.maturity - offer.created),
      }));
      return quotes.map(({ created }, index) => ({ quotes, index, market, time: created }));
    })
    .filter(({ market, time }) => market.maturity - time > 24 * HOUR)
    .toSorted((left, right) => left.time - right.time);

const NO_RESPONSE = { beaten: 0, answered: 0, controls: 0, movedAnyway: 0 };

/**
 * Measures how each best maker reacts to being beaten, against how much it moved just before.
 * @param options - `minimumSize` leaves out offers too small to be worth answering.
 * @remarks A maker that improves as often without being beaten isn't reacting. The replay already
 * holds such moves, so only the difference is something a backtest misses.
 */
export const measureResponse = (
  dataset: Dataset,
  options: { makerBuys: boolean; minimumSize: number; unreplacedLife?: number },
) => {
  const { makerBuys, minimumSize, unreplacedLife = HOUR } = options;
  const context = contextOf(dataset, unreplacedLife);
  const book = new HistoricalBook(dataset, unreplacedLife);
  const earlier = new HistoricalBook(dataset, unreplacedLife);
  const makers = new Map<Address, Omit<Response, 'medianDelay'> & { delays: number[] }>();
  for (const { quotes, index, market, time } of publicationsOf(context, makerBuys)) {
    const { maker, rate, cap } = quotes[index]!;
    if (cap < minimumSize) continue;
    book.advance(time - 1);
    const best = book.leader(market.id, makerBuys);
    if (!best || best.maker === maker) continue;
    const seconds = market.maturity - time;
    const gain = advantage(makerBuys, rate, rateAt(tickPrice(best.tick), seconds));
    if (gain < IMPROVEMENT.least || gain > IMPROVEMENT.most) continue;
    const seen = makers.get(best.maker) ?? { ...NO_RESPONSE, delays: [] };
    makers.set(best.maker, seen);
    seen.beaten += 1;
    const watch = { makerBuys, maker: best.maker };
    const delay = answerDelay(quotes, index + 1, { ...watch, time, level: rate });
    if (delay !== undefined) {
      seen.answered += 1;
      seen.delays.push(delay);
    }
    const before = time - ANSWER_SECONDS;
    earlier.advance(before);
    const then = earlier.leader(market.id, makerBuys);
    if (then?.maker !== best.maker) continue;
    const thenRate = rateAt(tickPrice(then.tick), seconds + ANSWER_SECONDS);
    const level = makerBuys ? thenRate - gain : thenRate + gain;
    const first = quotes.findLastIndex((quote, at) => at <= index && quote.created <= before) + 1;
    seen.controls += 1;
    if (answerDelay(quotes, first, { ...watch, time: before, level }) !== undefined)
      seen.movedAnyway += 1;
  }
  return new Map(
    [...makers].map(([maker, { delays, ...counts }]): [Address, Response] => {
      const sorted = delays.toSorted((left, right) => left - right);
      return [maker, { ...counts, medianDelay: sorted[Math.floor(sorted.length / 2)] ?? 0 }];
    }),
  );
};
