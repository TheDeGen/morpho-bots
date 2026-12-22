import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';

import { MorphoApiError } from './errors';

const ORIGIN = 'https://api.morpho.org';
const ATTEMPTS = 5;
/** Requests in flight at once, over all callers. */
const IN_FLIGHT = 16;
const TIMEOUT_MS = 30_000;

type Query = Readonly<Record<string, string | number>>;

const pageSchema = z.object({ cursor: z.string().nullish(), data: z.array(z.unknown()) });

let inFlight = 0;
const waiting: (() => void)[] = [];

const withSlot = async <T>(task: () => Promise<T>) => {
  if (inFlight >= IN_FLIGHT) await new Promise<void>((resolve) => waiting.push(resolve));
  else inFlight += 1;
  try {
    return await task();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else inFlight -= 1;
  }
};

const readOnce = async (url: URL) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!response.ok) {
    const { status } = response;
    throw new MorphoApiError(url.pathname, `status ${status}`, { status });
  }
  const body: unknown = await response.json();
  return body;
};

/** Reads one public Morpho API resource, retrying with backoff. @throws MorphoApiError at the last failure. */
export const readApi = async (path: string, query: Query = {}) => {
  const url = new URL(path, ORIGIN);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await withSlot(() => readOnce(url));
    } catch (error) {
      const isKnown = error instanceof MorphoApiError;
      if (isKnown && (error.status === 404 || attempt >= ATTEMPTS)) throw error;
      if (attempt >= ATTEMPTS)
        throw new MorphoApiError(path, error instanceof Error ? error.message : 'unknown', {
          cause: error,
        });
      await sleep(500 * 2 ** attempt);
    }
  }
};

/** Reads one page and the cursor of the next, absent on the last. */
export const readPage = async <T>(path: string, schema: z.ZodType<T>, query: Query) => {
  const page = pageSchema.parse(await readApi(path, query));
  return {
    items: page.data.map((item) => schema.parse(item)),
    cursor: page.data.length === 0 ? undefined : (page.cursor ?? undefined),
  };
};

/** Reads every page of a cursor-paginated resource. */
export const readAll = async <T>(path: string, schema: z.ZodType<T>, query: Query) => {
  const items: T[] = [];
  let cursor: string | undefined;
  do {
    const page = await readPage(path, schema, cursor === undefined ? query : { ...query, cursor });
    items.push(...page.items);
    cursor = page.cursor;
  } while (cursor !== undefined);
  return items;
};

/** Runs `task` over `items` with bounded concurrency, preserving order. */
export const mapConcurrent = async <T, R>(
  items: readonly T[],
  concurrency: number,
  task: (item: T) => Promise<R>,
) => {
  const results = Array.from<R>({ length: items.length });
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await task(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
};
