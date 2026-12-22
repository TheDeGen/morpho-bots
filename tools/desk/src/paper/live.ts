import { VENUE, readAll, readMarkets } from '@repo/fixed-income';

import type { ScannedBook } from '../scan/opportunities';

import { bookSchema, scannedBook } from '../scan/books';

const USDC_DECIMALS = 6;

/** Listed Markets maturing within `maximumDays`. */
export const readOpenMarkets = async (now: number, maximumDays: number) => {
  const markets = await readMarkets();
  const latest = now + maximumDays * 86_400;
  return markets.filter(
    (market) => market.listed && market.maturity > now && market.maturity < latest,
  );
};

/** The best takeable offer on each side of every open book. */
export const readBooks = async (now: number, maximumDays: number): Promise<ScannedBook[]> => {
  const books = await readAll('/v0/midnight/books', bookSchema, {
    chain_ids: VENUE.chainId,
    loan_tokens: VENUE.loanToken,
    maturity_gte: now,
    maturity_lte: now + maximumDays * 86_400,
    limit: 20,
  });
  return books.map((book) => scannedBook(book, USDC_DECIMALS));
};
