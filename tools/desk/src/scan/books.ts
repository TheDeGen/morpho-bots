import { hexSchema } from '@repo/fixed-income';
import { isAddress } from 'viem';
import { z } from 'zod';

import type { BookLevel, ScannedBook } from './opportunities';

const levelSchema = z.object({ tick: z.number(), units: z.string().transform(Number) });

/** One open book as the API returns it, with sizes in the loan token's smallest unit. */
export const bookSchema = z.object({
  market_id: hexSchema,
  loan_token: z.string().refine((value) => isAddress(value)),
  maturity: z.number(),
  bids: z.array(levelSchema),
  asks: z.array(levelSchema),
});

export type RawBook = z.infer<typeof bookSchema>;

const bestOf = (levels: readonly BookLevel[], isBid: boolean) =>
  levels.reduce<BookLevel | undefined>((best, level) => {
    if (!best) return level;
    return (isBid ? level.tick > best.tick : level.tick < best.tick) ? level : best;
  }, undefined);

/** Reduces a book to its best levels, in whole loan tokens. */
export const scannedBook = (book: RawBook, decimals: number): ScannedBook => {
  const scale = 10 ** decimals;
  const [bid, ask] = [bestOf(book.bids, true), bestOf(book.asks, false)];
  return {
    market: book.market_id,
    maturity: book.maturity,
    ...(bid ? { bid: { tick: bid.tick, units: bid.units / scale } } : {}),
    ...(ask ? { ask: { tick: ask.tick, units: ask.units / scale } } : {}),
  };
};
