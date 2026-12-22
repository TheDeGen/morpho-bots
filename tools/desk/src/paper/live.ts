import type { Hex } from 'viem';

import { z } from 'zod';

import type { MarketRecord } from '../data/types';
import type { PublicTake } from '../domain/desk';

import { mapConcurrent, readAll, readApi } from '../data/api';
import {
  hexSchema,
  readBlueRates,
  readMarkets,
  TAKE_EVENTS,
  takeSchema,
  tradesOf,
  VENUE,
} from '../data/collect';
import { DeskApiError } from '../errors';

const levelSchema = z.object({ tick: z.number() });
const bookSchema = z.object({
  market_id: hexSchema,
  bids: z.array(levelSchema),
  asks: z.array(levelSchema),
});
const groupSchema = z.object({ data: z.unknown() });

export type LiveBook = { market: Hex; bestBidTick?: number; bestAskTick?: number };

/** Listed Markets maturing within `maximumDays`. */
export const readOpenMarkets = async (now: number, maximumDays: number) => {
  const markets = await readMarkets();
  const latest = now + maximumDays * 86_400;
  return markets.filter(
    (market) => market.listed && market.maturity > now && market.maturity < latest,
  );
};

/** The best takeable tick on each side of every open book. */
export const readBooks = async (now: number, maximumDays: number): Promise<LiveBook[]> => {
  const books = await readAll('/v0/midnight/books', bookSchema, {
    chain_ids: VENUE.chainId,
    loan_tokens: VENUE.loanToken,
    maturity_gte: now,
    maturity_lte: now + maximumDays * 86_400,
    limit: 20,
  });
  return books.map((book) => ({
    market: book.market_id,
    ...(book.bids[0] ? { bestBidTick: Math.max(...book.bids.map((level) => level.tick)) } : {}),
    ...(book.asks[0] ? { bestAskTick: Math.min(...book.asks.map((level) => level.tick)) } : {}),
  }));
};

const isPublic = async (group: Hex) => {
  try {
    const path = `/v0/midnight/offer-groups/${group}`;
    return groupSchema.parse(await readApi(path, { chain_id: VENUE.chainId })).data !== null;
  } catch (error) {
    if (error instanceof DeskApiError && error.status === 404) return false;
    throw error;
  }
};

/** Takes of publicly listed offers since `from`, oldest first. */
export const readTakes = async (
  markets: readonly MarketRecord[],
  from: number,
  until: number,
): Promise<PublicTake[]> => {
  const legs = await mapConcurrent(
    markets.filter((market) => market.totalUnits > 0),
    8,
    (market) =>
      readAll(`/v0/midnight/markets/${market.id}/transactions`, takeSchema, {
        limit: 1000,
        event_types: TAKE_EVENTS,
        created_at_gte: from,
        created_at_lte: until - 1,
      }),
  );
  const trades = tradesOf(legs.flat());
  const groups = [...new Set(trades.map((trade) => trade.group))];
  const listed = await mapConcurrent(groups, 8, isPublic);
  const visible = new Set(groups.filter((_, index) => listed[index]));
  return trades
    .filter((trade) => visible.has(trade.group) && trade.units > 0 && trade.assets < trade.units)
    .map(({ t, market, makerBuys, units, assets }) => ({
      t,
      market,
      makerBuys,
      units,
      price: assets / units,
    }));
};

/** Blue's supply yield now and over the last thirty days. */
export const readFloating = async () => {
  const points = await readBlueRates('thirty_days');
  const latest = points.at(-1);
  if (!latest) throw new DeskApiError('Blue APY history', 'no observations');
  const total = points.reduce((sum, point) => sum + point.supplyApy, 0);
  return { floatingRate: latest.supplyApy, floatingAverage: total / points.length };
};
