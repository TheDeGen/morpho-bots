import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Hex } from 'viem';

import { createServer } from 'node:http';
import { getAddress, pad } from 'viem';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createListedMarkets, createRollsSource } from '../../src/discovery/morpho-api';
import { failureCode } from '../../src/failure';

const MIDNIGHT_ID: Hex = '0x6cb9f4a081803895ee5f8cb611c9a7ad7ccadd88d8a8343f478d9e5646efecac';
const KEY = 'test-api-key';
const ACCOUNT = getAddress('0x0000000000000000000000000000000000000101');
const CALLER = getAddress('0x0000000000000000000000000000000000000202');

type Seen = Readonly<{ url: string; headers: IncomingHttpHeaders }>;

const servers: ReturnType<typeof createServer>[] = [];

const serve = async (handle: (request: IncomingMessage, response: ServerResponse) => void) => {
  const seen: Seen[] = [];
  const server = createServer((request, response) => {
    seen.push({ url: request.url ?? '', headers: request.headers });
    handle(request, response);
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen };
};

afterEach(async () => {
  vi.restoreAllMocks();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

const transaction = (createdAt: number) => ({
  event_type: 'roll',
  tx_hash: '0x01',
  created_at: createdAt,
  data: { account: ACCOUNT, caller: CALLER },
});

describe('createRollsSource', () => {
  it.each([
    ['a non-roll type', { ...transaction(1), event_type: 'full_liquidation' }],
    ['a fractional time', transaction(1.5)],
    ['a negative time', transaction(-1)],
  ])('rejects a page carrying %s', async (_, row) => {
    const api = await serve((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ cursor: null, data: [row] }));
    });
    await expect(
      createRollsSource({ apiUrl: api.url, borrowers: undefined })(
        MIDNIGHT_ID,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
  });

  it('walks every page of rolls with the key', async () => {
    const api = await serve((request, response) => {
      const cursor = new URL(request.url ?? '', 'http://x').searchParams.get('cursor');
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify(
          cursor === null
            ? { cursor: 'next', data: [transaction(1)] }
            : { cursor: null, data: [transaction(2)] },
        ),
      );
    });
    const read = createRollsSource({ apiUrl: api.url, apiKey: KEY, borrowers: undefined });

    const rows = await read(MIDNIGHT_ID, new AbortController().signal);

    expect(rows.map(({ createdAt }) => createdAt)).toStrictEqual([1, 2]);
    expect(api.seen.map(({ headers }) => headers['x-api-key'])).toStrictEqual([KEY, KEY]);
    expect(
      api.seen.map(({ url }) => new URL(url, 'http://x').searchParams.get('event_types')),
    ).toStrictEqual(['roll', 'roll']);
  });

  it("keeps only the listed borrowers' rolls", async () => {
    const other = getAddress('0x0000000000000000000000000000000000000303');
    const api = await serve((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          cursor: null,
          data: [
            transaction(1),
            { ...transaction(2), data: { account: other.toLowerCase(), caller: CALLER } },
          ],
        }),
      );
    });
    const read = createRollsSource({ apiUrl: api.url, borrowers: [other] });

    const rows = await read(MIDNIGHT_ID, new AbortController().signal);

    expect(rows.map(({ account, createdAt }) => ({ account, createdAt }))).toStrictEqual([
      { account: other, createdAt: 2 },
    ]);
  });

  it('never follows a redirect, so the key never reaches another origin', async () => {
    const elsewhere = await serve((_, response) => response.end('{"cursor":null,"data":[]}'));
    const api = await serve((_, response) => {
      response.statusCode = 302;
      response.setHeader('location', `${elsewhere.url}/v0/midnight/markets/x/transactions`);
      response.end();
    });
    const read = createRollsSource({ apiUrl: api.url, apiKey: KEY, borrowers: undefined });

    await expect(read(MIDNIGHT_ID, new AbortController().signal)).rejects.toThrow();
    expect(api.seen[0]?.headers['x-api-key']).toBe(KEY);
    expect(elsewhere.seen).toStrictEqual([]);
  });

  it('fails a refused request as a Morpho API failure, so it logs by that code', async () => {
    const api = await serve((_, response) => {
      response.statusCode = 400;
      response.end('refused');
    });

    const walk = createRollsSource({ apiUrl: api.url, apiKey: KEY, borrowers: undefined })(
      MIDNIGHT_ID,
      new AbortController().signal,
    );

    await expect(walk.catch(failureCode)).resolves.toBe('morpho_api_failed');
  });

  it('gives up a hanging request, without retrying, once the effect aborts', async () => {
    const api = await serve(() => {});
    const read = createRollsSource({ apiUrl: api.url, apiKey: KEY, borrowers: undefined });
    const controller = new AbortController();

    const walk = read(MIDNIGHT_ID, controller.signal);
    setTimeout(() => controller.abort(), 50);

    await expect(walk).rejects.toThrow();
    expect(api.seen).toHaveLength(1);
  });

  it('cuts a Retry-After backoff short once the effect aborts', async () => {
    const api = await serve((_, response) => {
      response.statusCode = 429;
      response.setHeader('retry-after', '4');
      response.end();
    });
    const read = createRollsSource({ apiUrl: api.url, apiKey: KEY, borrowers: undefined });
    const controller = new AbortController();

    const startedAt = Date.now();
    const walk = read(MIDNIGHT_ID, controller.signal);
    setTimeout(() => controller.abort(), 100);

    await expect(walk).rejects.toMatchObject({ name: 'AbortError' });
    // Wall-clock bound: the backoff would otherwise hold the walk for the full Retry-After.
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(api.seen).toHaveLength(1);
  });
});

describe('createListedMarkets', () => {
  const LISTED: Hex = '0x6CB9F4A081803895EE5F8CB611C9A7AD7CCADD88D8A8343F478D9E5646EFECAC';
  const MAX_AGE_MS = 10 * 60_000;

  it("lists this chain's markets, serves the last listing within its age, and fails past it", async () => {
    const api = { up: true };
    const server = await serve((request, response) => {
      if (!api.up) {
        response.statusCode = 404;
        response.end();
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          cursor: null,
          data: [
            { chain_id: 8453, market_id: LISTED },
            { chain_id: 1, market_id: pad('0x01', { size: 32 }) },
          ],
        }),
      );
    });
    const listed = createListedMarkets({
      apiUrl: server.url,
      apiKey: KEY,
      chainId: 8453,
      maxAgeMs: MAX_AGE_MS,
    });

    expect([...(await listed(0))]).toStrictEqual([LISTED.toLowerCase()]);
    expect(new URL(server.seen[0]!.url, 'http://x').searchParams.get('listed')).toBe('true');
    api.up = false;
    expect([...(await listed(MAX_AGE_MS))]).toStrictEqual([LISTED.toLowerCase()]);
    await expect(listed(MAX_AGE_MS + 1)).rejects.toThrow();
  });

  it.each([
    [
      'keeps the last good listing when a response carries a malformed row',
      [
        { chain_id: 8453, market_id: LISTED },
        { chain_id: 8453, market_id: 'not an id' },
      ],
    ],
    ['treats a listing with no market on this chain as a failed read', []],
  ])('%s', async (_, failing: readonly Record<string, unknown>[]) => {
    const api = { failing: false };
    const server = await serve((_request, response) => {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          cursor: null,
          data: api.failing ? failing : [{ chain_id: 8453, market_id: LISTED }],
        }),
      );
    });
    const listed = createListedMarkets({ apiUrl: server.url, chainId: 8453, maxAgeMs: MAX_AGE_MS });

    expect([...(await listed(0))]).toStrictEqual([LISTED.toLowerCase()]);
    api.failing = true;
    expect([...(await listed(1))]).toStrictEqual([LISTED.toLowerCase()]);
    await expect(listed(MAX_AGE_MS + 1)).rejects.toThrow();
  });

  it('fails a listing that runs out its time budget as a Morpho API failure', async () => {
    const server = await serve(() => {});
    vi.spyOn(AbortSignal, 'timeout').mockImplementationOnce(() =>
      AbortSignal.abort(new DOMException('the listing timed out', 'TimeoutError')),
    );
    const listed = createListedMarkets({ apiUrl: server.url, chainId: 8453, maxAgeMs: MAX_AGE_MS });

    await expect(listed(0).catch(failureCode)).resolves.toBe('morpho_api_failed');
  });

  it('fails while it has never read a listing', async () => {
    const server = await serve((_, response) => {
      response.statusCode = 404;
      response.end();
    });
    const listed = createListedMarkets({ apiUrl: server.url, chainId: 8453, maxAgeMs: MAX_AGE_MS });
    await expect(listed(0)).rejects.toThrow();
  });
});
