import type { TradeRecord } from '@repo/fixed-income';
import type { Hex } from 'viem';

import { rateAt } from '@repo/fixed-income';

import type { Dataset, OfferRecord } from '../data/types';

/** The simple annual rate an offer stood at, `secondsToMaturity` before its Market matured. */
export const offerRate = (offer: Pick<OfferRecord, 'rate' | 'price'>, secondsToMaturity: number) =>
  offer.rate ?? rateAt(offer.price!, secondsToMaturity);

/** An offer with the time it stopped being takeable. */
export type LiveOffer = OfferRecord & { end: number };

export const sideKey = (market: Hex, makerBuys: boolean) =>
  `${market}:${makerBuys ? 'buy' : 'sell'}`;

const lastFills = (trades: readonly TradeRecord[]) => {
  const last = new Map<Hex, number>();
  for (const trade of trades) last.set(trade.group, Math.max(trade.t, last.get(trade.group) ?? 0));
  return last;
};

/** For each maker and book side, the sorted times at which it published there. */
const publicationTimes = (offers: readonly OfferRecord[]) => {
  const times = new Map<string, number[]>();
  for (const offer of offers) {
    const key = `${offer.maker}:${sideKey(offer.market, offer.makerBuys)}`;
    const existing = times.get(key);
    if (existing) existing.push(offer.created);
    else times.set(key, [offer.created]);
  }
  for (const list of times.values()) list.sort((left, right) => left - right);
  return times;
};

/** How many of some ascending numbers are at most `value`, which is also the next one's index. */
export const countUpTo = (sorted: readonly number[], value: number) => {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (sorted[middle]! > value) high = middle;
    else low = middle + 1;
  }
  return low;
};

/**
 * Finds when each offer stopped being takeable.
 * @param unreplacedLife - Seconds a cancelled offer its maker never replaced is assumed to have
 * lived, since the API records that it was cancelled but not when.
 */
export const withEnds = (
  dataset: Pick<Dataset, 'offers' | 'trades'>,
  unreplacedLife: number,
): LiveOffer[] => {
  const fills = lastFills(dataset.trades);
  const publications = publicationTimes(dataset.offers);
  return dataset.offers.map((offer) => {
    const filled = fills.get(offer.group);
    if (offer.status === 'filled') return { ...offer, end: filled ?? offer.created };
    if (offer.status !== 'cancelled') return { ...offer, end: offer.expiry };
    const key = `${offer.maker}:${sideKey(offer.market, offer.makerBuys)}`;
    const times = publications.get(key) ?? [];
    const replaced = times[countUpTo(times, offer.created)];
    const end = replaced ?? Math.max(offer.created + unreplacedLife, filled ?? 0);
    return { ...offer, end: Math.min(offer.expiry, end) };
  });
};
