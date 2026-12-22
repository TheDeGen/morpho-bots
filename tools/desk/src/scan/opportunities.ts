import type { Hex } from 'viem';

import { YEAR, rateAt, tickPrice } from '@repo/fixed-income';

/** The best offer on one side of a book, in units of the loan token. */
export type BookLevel = { tick: number; units: number };

export type ScannedBook = { market: Hex; maturity: number; bid?: BookLevel; ask?: BookLevel };

/** Something a taker could act on at once, valued in the loan token after gas. */
export type Opportunity = {
  market: Hex;
  /**
   * `crossed` books pay for buying at the ask and selling to the bid. A `cheap-loan` earns more than
   * fair to maturity. A `rich-bid` pays more for a loan than it is worth, to whoever holds one.
   */
  kind: 'crossed' | 'cheap-loan' | 'rich-bid';
  /** Rate the taker would get, or give up. */
  rate: number;
  dollars: number;
  gain: number;
};

type Limits = {
  /** Largest amount to value, since a small desk can't take more. */
  capital: number;
  /** Cost of taking, for each transaction. */
  gas: number;
  /** Rate a loan of this length is worth, absent where the desk has no view. */
  fair?: (secondsToMaturity: number) => number;
};

const crossing = (book: ScannedBook, seconds: number, { capital, gas }: Limits) => {
  const { market, bid, ask } = book;
  if (!bid || !ask || bid.tick <= ask.tick) return [];
  const price = tickPrice(ask.tick);
  const units = Math.min(bid.units, ask.units, capital / price);
  const gain = units * (tickPrice(bid.tick) - price) - gas;
  const rate = rateAt(price, seconds);
  return [{ market, kind: 'crossed' as const, rate, dollars: units * price, gain }];
};

/** Values the best offers of a book at `time`. Returns only what pays more than its gas. */
export const findOpportunities = (book: ScannedBook, time: number, limits: Limits) => {
  const { market, bid, ask } = book;
  const seconds = book.maturity - time;
  if (seconds <= 0) return [];
  const found: Opportunity[] = crossing(book, seconds, limits);
  const fair = limits.fair?.(seconds);
  const value = (kind: 'cheap-loan' | 'rich-bid', level: BookLevel, sign: 1 | -1) => {
    if (fair === undefined) return;
    const price = tickPrice(level.tick);
    const dollars = Math.min(level.units * price, limits.capital);
    const rate = rateAt(price, seconds);
    const gain = (sign * (rate - fair) * dollars * seconds) / YEAR - limits.gas;
    found.push({ market, kind, rate, dollars, gain });
  };
  if (ask) value('cheap-loan', ask, 1);
  if (bid) value('rich-bid', bid, -1);
  return found.filter((item) => item.gain > 0);
};
