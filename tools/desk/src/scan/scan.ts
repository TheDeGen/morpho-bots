import type { Address } from 'viem';

import { getAddress } from 'viem';
import { z } from 'zod';

import type { RawBook } from './books';
import type { Opportunity } from './opportunities';

import { mapConcurrent, readAll, readApi } from '../data/api';
import { VENUE } from '../data/collect';
import { bookSchema, scannedBook } from './books';
import { findOpportunities } from './opportunities';

/** Every chain Midnight runs on. */
const CHAINS = [1, 8_453, 42_161, 4_663, 5_042, 4_217];

const tokenSchema = z.object({ data: z.object({ symbol: z.string(), decimals: z.number() }) });
const priceSchema = z.object({ data: z.object({ price: z.number() }) });

type ChainBook = RawBook & { chainId: number };

const readToken = async (chainId: number, token: Address) => {
  const path = `/v0/tokens/${chainId}:${token}`;
  const [info, price] = await Promise.all([readApi(path), readApi(`${path}/price`)]);
  return { ...tokenSchema.parse(info).data, price: priceSchema.parse(price).data.price };
};

type Finding = Opportunity & { chainId: number; token: string };

/**
 * Scans every open book on every chain, best finding first.
 * @remarks Only the desk's own venue has a fair rate, so elsewhere it finds crossed books alone.
 * @returns The findings, in dollars, and how many books were read.
 */
export const scan = async (options: {
  now: number;
  capital: number;
  gas: number;
  fair: (secondsToMaturity: number) => number;
}) => {
  const { now, capital, gas, fair } = options;
  const query = { maturity_gte: now, limit: 20 };
  const chains = await mapConcurrent(CHAINS, 3, async (chainId) => {
    const books = await readAll('/v0/midnight/books', bookSchema, { ...query, chain_ids: chainId });
    return books.map((book): ChainBook => ({ ...book, chainId }));
  });
  const books = chains.flat();
  const two = (book: ChainBook) => book.bids.length > 0 && book.asks.length > 0;
  const own = (book: ChainBook) =>
    book.chainId === VENUE.chainId && getAddress(book.loan_token) === VENUE.loanToken;
  const quoted = books.filter((book) => two(book) || own(book));
  const byToken = Map.groupBy(quoted, (book) => `${book.chainId}:${getAddress(book.loan_token)}`);
  const found = await mapConcurrent([...byToken.values()], 4, async (group): Promise<Finding[]> => {
    const { chainId, loan_token: address } = group[0]!;
    const token = await readToken(chainId, getAddress(address));
    const limits = {
      capital: capital / token.price,
      gas: gas / token.price,
      ...(own(group[0]!) ? { fair } : {}),
    };
    return group
      .flatMap((book) => findOpportunities(scannedBook(book, token.decimals), now, limits))
      .map((item) => ({
        ...item,
        dollars: item.dollars * token.price,
        gain: item.gain * token.price,
        chainId,
        token: token.symbol,
      }));
  });
  const findings = found.flat().toSorted((left, right) => right.gain - left.gain);
  return { findings, books: books.length };
};
