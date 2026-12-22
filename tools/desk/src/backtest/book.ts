import type { MarketRecord, TradeRecord } from '@repo/fixed-income';
import type { Address, Hex } from 'viem';

import { makerTick, rateTick, tickPrice } from '@repo/fixed-income';

import type { Dataset } from '../data/types';
import type { Funding } from './funding';
import type { LiveOffer } from './offers';

import { inferFunding } from './funding';
import { sideKey, withEnds } from './offers';

/** The Router lists no smaller offer, in USDC. */
export const MINIMUM_OFFER = 10;

/** One offer a taker could have reached. */
type Quote = { tick: number; units: number; maker: Address };

/** The public offer book of every Market, replayed forward in time. */
export class HistoricalBook {
  readonly #offers: readonly LiveOffer[];
  readonly #isFunded: Funding;
  readonly #markets: ReadonlyMap<Hex, MarketRecord>;
  readonly #sides = new Map<string, Set<LiveOffer>>();
  readonly #consumed = new Map<Hex, number>();
  #next = 0;
  #time = 0;

  constructor(dataset: Dataset, unreplacedLife = 3_600) {
    this.#markets = new Map(dataset.markets.map((market) => [market.id, market]));
    const offers = withEnds(dataset, unreplacedLife);
    this.#isFunded = inferFunding(dataset, offers);
    this.#offers = offers
      .filter((offer) => !offer.restricted && offer.end > Math.max(offer.created, offer.start))
      .toSorted((left, right) => left.created - right.created);
  }

  /** Moves the book to `time`, which never goes back. */
  advance(time: number) {
    this.#time = time;
    while (this.#next < this.#offers.length && this.#offers[this.#next]!.created <= time) {
      const offer = this.#offers[this.#next]!;
      const key = sideKey(offer.market, offer.makerBuys);
      const side = this.#sides.get(key);
      if (side) side.add(offer);
      else this.#sides.set(key, new Set([offer]));
      this.#next += 1;
    }
  }

  /** Records that a take used up part of its group. */
  consume(trade: TradeRecord, inAssets: boolean) {
    const used = inAssets ? trade.assets : trade.units;
    this.#consumed.set(trade.group, (this.#consumed.get(trade.group) ?? 0) + used);
  }

  /** The side's takeable offers, best for a taker first. */
  levels(market: Hex, makerBuys: boolean): Quote[] {
    return [...this.#takeable(market, makerBuys)].toSorted((left, right) =>
      makerBuys ? right.tick - left.tick : left.tick - right.tick,
    );
  }

  /** The side's best takeable offer. */
  leader(market: Hex, makerBuys: boolean) {
    let best: Quote | undefined;
    for (const quote of this.#takeable(market, makerBuys))
      if (!best || (makerBuys ? quote.tick > best.tick : quote.tick < best.tick)) best = quote;
    return best;
  }

  /** The tick of the side's best takeable offer. */
  best(market: Hex, makerBuys: boolean) {
    return this.leader(market, makerBuys)?.tick;
  }

  *#takeable(id: Hex, makerBuys: boolean): Generator<Quote> {
    const side = this.#sides.get(sideKey(id, makerBuys));
    const market = this.#markets.get(id);
    if (!side || !market) return;
    const seconds = market.maturity - this.#time;
    for (const offer of side) {
      if (offer.end <= this.#time) {
        side.delete(offer);
        continue;
      }
      const left = offer.cap - (this.#consumed.get(offer.group) ?? 0);
      if (offer.start > this.#time || left < MINIMUM_OFFER) continue;
      if (!this.#isFunded(offer.maker, makerBuys, this.#time)) continue;
      const tick =
        offer.rate === undefined
          ? makerTick(offer.price!, makerBuys, market.tickGranularity)
          : rateTick({ rate: offer.rate, makerBuys }, seconds, market.tickGranularity);
      const price = tickPrice(tick);
      const units = offer.capInAssets ? left / price : left;
      if (units * price >= MINIMUM_OFFER) yield { tick, units, maker: offer.maker };
    }
  }
}
