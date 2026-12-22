import type { MarketRecord, TradeRecord } from '@repo/fixed-income';
import type { Address, Hex } from 'viem';

import { makerTick, rateTick, tickPrice } from '@repo/fixed-income';

import type { Dataset } from '../data/types';
import type { LiveOffer } from './offers';

type Evidence = { times: number[]; funded: boolean[] };

const fundingKey = (maker: Address, makerBuys: boolean) => `${maker}:${makerBuys ? 'buy' : 'sell'}`;

/** Whether a maker's offers on one side could really be taken at `time`. */
export type Funding = (maker: Address, makerBuys: boolean, time: number) => boolean;

/** Reads the next evidence at or after `time`, or the last when none follows. */
const evidenceAt = ({ times, funded }: Evidence, time: number) => {
  let low = 0;
  let high = times.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (times[middle]! >= time) high = middle;
    else low = middle + 1;
  }
  return funded[Math.min(low, times.length - 1)]!;
};

const liveAt = (offers: readonly LiveOffer[], time: number) =>
  offers.filter(
    (offer) => offer.created < time && offer.start < time && offer.end > time && !offer.restricted,
  );

const offerTick = (offer: LiveOffer, market: MarketRecord, time: number) => {
  const { makerBuys, rate } = offer;
  const spacing = market.tickGranularity;
  return rate === undefined
    ? makerTick(offer.price!, makerBuys, spacing)
    : rateTick({ rate, makerBuys }, market.maturity - time, spacing);
};

/** Makers whose offer beat the price a taker accepted, so the taker couldn't have reached it. */
const passedOver = (trade: TradeRecord, offers: readonly LiveOffer[], market: MarketRecord) => {
  const price = trade.assets / trade.units;
  const makers = new Set<Address>();
  for (const offer of liveAt(offers, trade.t)) {
    const theirs = tickPrice(offerTick(offer, market, trade.t));
    const margin = 1 / trade.units / 1e6 + 1e-7;
    if (trade.makerBuys ? theirs > price + margin : theirs < price - margin)
      makers.add(offer.maker);
  }
  return makers;
};

/**
 * Infers funding from takes. The API calls an offer active even when its maker's wallet can't pay
 * for it, but takers reach the best offer that settles, so a maker passed over was unfunded and a
 * maker taken was funded. One without evidence is assumed funded.
 * @remarks This uses later takes to judge an earlier book, which a live desk reads directly.
 */
export const inferFunding = (
  dataset: Pick<Dataset, 'markets' | 'trades'>,
  offers: readonly LiveOffer[],
): Funding => {
  const markets = new Map(dataset.markets.map((market) => [market.id, market]));
  const sides = Map.groupBy(offers, (offer) => `${offer.market}:${offer.makerBuys}`);
  const indexed = new Set(offers.map((offer) => `${offer.group}:${offer.market}`));
  const evidence = new Map<string, Evidence>();
  const record = (key: string, time: number, funded: boolean) => {
    const known = evidence.get(key) ?? { times: [], funded: [] };
    known.times.push(time);
    known.funded.push(funded);
    evidence.set(key, known);
  };
  for (const [, takes] of Map.groupBy(dataset.trades, (trade): Hex => trade.tx)) {
    const taken = new Set(takes.map((take) => fundingKey(take.maker, take.makerBuys)));
    for (const key of taken) record(key, takes[0]!.t, true);
    const passed = new Set<string>();
    for (const take of takes) {
      const market = markets.get(take.market);
      const isPublic = indexed.has(`${take.group}:${take.market}`);
      if (!market || !isPublic || take.units <= 0 || take.assets >= take.units) continue;
      const side = sides.get(`${take.market}:${take.makerBuys}`) ?? [];
      for (const maker of passedOver(take, side, market))
        passed.add(fundingKey(maker, take.makerBuys));
    }
    for (const key of passed) if (!taken.has(key)) record(key, takes[0]!.t, false);
  }
  return (maker, makerBuys, time) => {
    const known = evidence.get(fundingKey(maker, makerBuys));
    return known === undefined || evidenceAt(known, time);
  };
};
