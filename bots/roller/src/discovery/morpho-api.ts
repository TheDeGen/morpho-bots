import type { Address, Hex } from 'viem';

import { collectPages, fetchWithRetry, tryCatch } from '@repo/utils';
import { setTimeout as sleep } from 'node:timers/promises';
import { getAddress, isAddress, isAddressEqual, isHex, size } from 'viem';

import { MorphoApiError } from '../errors';

const PAGE_LIMIT = 100;
const MAX_PAGES = 100;
const REQUEST_TIMEOUT_MS = 5_000;

/** One indexed Midnight transaction of a market, as much of it as the reports read. */
export type MarketTransaction = Readonly<{
  type: string;
  account: Address;
  caller: Address;
  txHash: Hex;
  createdAt: number;
}>;

type ApiOptions = Readonly<{ apiUrl: string; apiKey?: string | undefined; fetch?: typeof fetch }>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null;

const addressAt = (data: Record<string, unknown>, field: string) => {
  const value = data[field];
  if (typeof value !== 'string' || !isAddress(value, { strict: false }))
    throw new MorphoApiError(`a transaction has no ${field} address`);
  return getAddress(value);
};

const parseTransaction = (raw: unknown): MarketTransaction => {
  if (!isRecord(raw) || !isRecord(raw.data)) throw new MorphoApiError('a transaction has no data');
  const { event_type: type, tx_hash: txHash, created_at: createdAt } = raw;
  if (
    type !== 'roll' ||
    typeof txHash !== 'string' ||
    !isHex(txHash) ||
    typeof createdAt !== 'number' ||
    !Number.isSafeInteger(createdAt) ||
    createdAt < 0
  )
    throw new MorphoApiError('a roll has no roll type, hash or whole-second time');
  return {
    type,
    account: addressAt(raw.data, 'account'),
    caller: addressAt(raw.data, 'caller'),
    txHash,
    createdAt,
  };
};

const parsePage = <T>(body: unknown, parseRow: (raw: unknown) => T) => {
  if (!isRecord(body) || !Array.isArray(body.data)) throw new MorphoApiError('a page has no data');
  const { cursor } = body;
  if (cursor !== null && cursor !== undefined && typeof cursor !== 'string')
    throw new MorphoApiError('a page has a malformed cursor');
  return { cursor: cursor ?? null, data: body.data.map(parseRow) };
};

/**
 * Every row of `path`, walking its cursor to the end; a failed page fails the walk, so callers never
 * see a partial list. Never follows a redirect, which would carry `x-api-key` to another origin
 * (https://fetch.spec.whatwg.org/#http-redirect-fetch).
 */
const walkPages = async <T>(
  options: ApiOptions,
  request: Readonly<{ path: string; query: Record<string, string>; parseRow: (raw: unknown) => T }>,
  signal: AbortSignal,
): Promise<T[]> => {
  const fetcher = options.fetch ?? fetch;
  const fetchPage = async (cursor: string | null) => {
    const query = new URLSearchParams({ limit: String(PAGE_LIMIT), ...request.query });
    if (cursor) query.set('cursor', cursor);
    const body = await fetchWithRetry(
      async () => {
        const response = await fetcher(`${options.apiUrl}${request.path}?${query.toString()}`, {
          headers: options.apiKey ? { 'x-api-key': options.apiKey } : {},
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
        });
        const json = response.ok ? await tryCatch(response.json()) : undefined;
        return { data: json?.data ?? undefined, response };
      },
      {
        label: `Morpho API ${request.path}`,
        sleep: (ms) => sleep(ms, undefined, { signal }),
        maxWaitMs: REQUEST_TIMEOUT_MS,
      },
    );
    return parsePage(body, request.parseRow);
  };
  const walked = await tryCatch(collectPages(fetchPage, { maxPages: MAX_PAGES }));
  if (walked.error instanceof MorphoApiError || (walked.error && signal.aborted))
    throw walked.error;
  if (walked.error) throw new MorphoApiError('a page request failed', { cause: walked.error });
  if (walked.data.truncated) throw new MorphoApiError(`more than ${MAX_PAGES} pages`);
  return walked.data.rows;
};

/**
 * Every `roll` the Morpho API indexes for one Midnight Market, or only those of `borrowers` when
 * given.
 * @see https://api.morpho.org/v0/midnight/markets/{marketId}/transactions
 */
export const createRollsSource =
  (options: ApiOptions & Readonly<{ borrowers: readonly Address[] | undefined }>) =>
  async (midnightId: Hex, signal: AbortSignal): Promise<readonly MarketTransaction[]> => {
    const rolls = await walkPages(
      options,
      {
        path: `/v0/midnight/markets/${midnightId}/transactions`,
        query: { event_types: 'roll' },
        parseRow: parseTransaction,
      },
      signal,
    );
    const { borrowers } = options;
    return borrowers === undefined
      ? rolls
      : rolls.filter(({ account }) =>
          borrowers.some((borrower) => isAddressEqual(borrower, account)),
        );
  };

type ListedRow = Readonly<{ chainId: number; midnightId: Hex }>;

const parseListedRow = (raw: unknown): ListedRow => {
  const midnightId = isRecord(raw) ? raw.market_id : undefined;
  const chainId = isRecord(raw) ? raw.chain_id : undefined;
  if (
    typeof chainId !== 'number' ||
    typeof midnightId !== 'string' ||
    !isHex(midnightId) ||
    size(midnightId) !== 32
  )
    throw new MorphoApiError('a listed market has no chain or 32-byte id');
  return { chainId, midnightId };
};

/** How long a whole listing walk may take, its pages and retries together. */
const LISTING_TIMEOUT_MS = 30_000;

/**
 * The Midnight Markets the Morpho API lists on `chainId`, lowercased. A failed read serves the last
 * good listing while it is at most `maxAgeMs` old, then throws, so scope never widens or silently
 * shrinks on an outage. Starts with no listing, so a start that cannot read one fails.
 * @see https://api.morpho.org/v0/midnight/markets?listed=true
 */
export const createListedMarkets = (
  options: ApiOptions & Readonly<{ chainId: number; maxAgeMs: number }>,
) => {
  let last: Readonly<{ ids: ReadonlySet<Hex>; at: number }> | undefined;
  return async (now: number): Promise<ReadonlySet<Hex>> => {
    const read = await tryCatch(
      walkPages(
        options,
        { path: '/v0/midnight/markets', query: { listed: 'true' }, parseRow: parseListedRow },
        AbortSignal.timeout(LISTING_TIMEOUT_MS),
      ),
    );
    if (!read.error) {
      const ids = read.data.flatMap(({ chainId, midnightId }) =>
        chainId === options.chainId ? [midnightId.toLowerCase() as Hex] : [],
      );
      if (ids.length > 0) {
        last = { ids: new Set(ids), at: now };
        return last.ids;
      }
    }
    if (last !== undefined && now - last.at <= options.maxAgeMs) return last.ids;
    if (!read.error) throw new MorphoApiError('the listing names no market on this chain');
    if (read.error instanceof MorphoApiError) throw read.error;
    throw new MorphoApiError('the listing read failed', { cause: read.error });
  };
};
