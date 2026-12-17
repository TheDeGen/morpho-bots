import { BlueMarket, BlueMarketParams } from '@morpho-org/morpho-sdk/entities';
import { UnsupportedBlueMarketIrmError } from '@morpho-org/morpho-sdk/errors';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { type Address, isAddressEqual } from 'viem';
import { describe, expect, test, vi } from 'vitest';

import { BASE_CHAIN_ID } from '../../../src/config/supported-chains.utils';
import { ReferenceAdapterError } from '../../../src/errors';
import { createBlueReferenceReader } from '../../../src/infrastructure/reference/blue-reference-reader.utils';

const BLUE = getChainAddress(BASE_CHAIN_ID, 'blue');
const ADAPTIVE_CURVE_IRM = getChainAddress(BASE_CHAIN_ID, 'adaptiveCurveIrm');
const ORACLE: Address = '0x4444444444444444444444444444444444444444';
const WAD = 10n ** 18n;
const SHARES_PER_ASSET = 10n ** 6n;
/** Accrual is a no-op before a market's `lastUpdate`, so block timestamps must follow it. */
const LAST_UPDATE = 1_700_000_000n;

/** Zero-address IRM keeps `accrueInterest` deterministic, isolating the share-value assertions. */
const paramsOf = (overrides: { irm?: Address; lltv?: bigint } = {}) =>
  new BlueMarketParams({
    loanToken: '0x2222222222222222222222222222222222222222',
    collateralToken: '0x3333333333333333333333333333333333333333',
    oracle: ORACLE,
    irm: '0x0000000000000000000000000000000000000000',
    lltv: 860_000_000_000_000_000n,
    ...overrides,
  });
const params = paramsOf();
const marketId = params.id;

const market = (overrides: Partial<ConstructorParameters<typeof BlueMarket>[0]> = {}) =>
  new BlueMarket({
    params,
    totalSupplyAssets: 0n,
    totalSupplyShares: 0n,
    totalBorrowAssets: 0n,
    totalBorrowShares: 0n,
    lastUpdate: 0n,
    fee: 0n,
    ...overrides,
  });

const funded = (
  totalSupplyAssets: bigint,
  overrides: Partial<ConstructorParameters<typeof BlueMarket>[0]> = {},
) =>
  market({
    totalSupplyAssets,
    totalSupplyShares: 1_000_000_000n * SHARES_PER_ASSET,
    lastUpdate: LAST_UPDATE,
    ...overrides,
  });

const head = { blockNumber: 1_000n, timestamp: LAST_UPDATE + 2_000n };

type Read = {
  address: Address;
  functionName: string;
  args?: readonly unknown[];
  blockNumber: bigint;
};

/**
 * A chain holding one Blue Market. Its oracle and every Blue function but `idToMarketParams` and
 * `market` fail, so a checkpoint that requested either would reject.
 */
const chain = (
  held: BlueMarket,
  blocks: { latest: bigint; timestampOf: (blockNumber: bigint) => bigint },
) => {
  const readContract = vi.fn(async ({ address, functionName }: Read) => {
    const { params: read } = held;
    if (isAddressEqual(address, BLUE) && functionName === 'idToMarketParams')
      return [read.loanToken, read.collateralToken, read.oracle, read.irm, read.lltv];
    if (isAddressEqual(address, BLUE) && functionName === 'market')
      return [
        held.totalSupplyAssets,
        held.totalSupplyShares,
        held.totalBorrowAssets,
        held.totalBorrowShares,
        held.lastUpdate,
        held.fee,
      ];
    if (isAddressEqual(address, ADAPTIVE_CURVE_IRM) && functionName === 'rateAtTarget')
      return held.rateAtTarget;
    throw new Error(`unexpected read ${functionName} on ${address}`);
  });
  return {
    readContract,
    getBlock: async (parameters: { blockTag: 'latest' } | { blockNumber: bigint }) =>
      'blockTag' in parameters
        ? { number: blocks.latest, timestamp: blocks.timestampOf(blocks.latest) }
        : { number: parameters.blockNumber, timestamp: blocks.timestampOf(parameters.blockNumber) },
  };
};

const twoSecondBlocks = (latest: bigint) => ({
  latest,
  timestampOf: (block: bigint) => LAST_UPDATE + block * 2n,
});

describe('createBlueReferenceReader', () => {
  test('rejects a historical checkpoint whose block predates the reference market', async () => {
    const reader = createBlueReferenceReader(
      marketId,
      chain(market(), { latest: 1_000n, timestampOf: (block) => block }) as never,
      BASE_CHAIN_ID,
    );

    const error: unknown = await reader
      .readAtOrBefore(500n, { blockNumber: 1_000n, timestamp: 1_000n })
      .catch((value) => value);

    expect(error).toBeInstanceOf(ReferenceAdapterError);
    expect(error).toMatchObject({ operation: 'reference-uninitialized' });
  });

  test('rejects a market that exists but holds no supply shares', async () => {
    const reader = createBlueReferenceReader(
      marketId,
      chain(market({ lastUpdate: LAST_UPDATE }), {
        latest: 1_000n,
        timestampOf: (block) => block,
      }) as never,
      BASE_CHAIN_ID,
    );

    await expect(reader.readLatest()).rejects.toMatchObject({
      operation: 'reference-uninitialized',
    });
  });

  test('accrues a funded market at its block timestamp and prices one WAD of shares', async () => {
    const accruing = funded(1_002_000_000n, {
      params: paramsOf({ irm: ADAPTIVE_CURVE_IRM }),
      totalBorrowAssets: 900_000_000n,
      totalBorrowShares: 900_000_000n * SHARES_PER_ASSET,
      rateAtTarget: 1_268_391_679n,
    });
    const base = chain(accruing, twoSecondBlocks(1_000n));
    const reader = createBlueReferenceReader(accruing.params.id, base as never, BASE_CHAIN_ID);

    const accrued = accruing.accrueInterest(LAST_UPDATE + 2_000n).toSupplyAssets(WAD);
    expect(accrued).toBeGreaterThan(accruing.toSupplyAssets(WAD));
    expect(await reader.readLatest()).toEqual({
      blockNumber: 1_000n,
      timestamp: LAST_UPDATE + 2_000n,
      supplyAssetsPerWadShares: accrued,
    });
    expect(base.readContract.mock.calls.map(([read]) => read)).toEqual([
      expect.objectContaining({ address: BLUE, functionName: 'idToMarketParams' }),
      expect.objectContaining({ address: BLUE, functionName: 'market' }),
      expect.objectContaining({ address: ADAPTIVE_CURVE_IRM, functionName: 'rateAtTarget' }),
    ]);
    for (const [read] of base.readContract.mock.calls)
      expect(read).toMatchObject({ args: [accruing.params.id], blockNumber: 1_000n });
  });

  test('refuses to accrue a borrowed market whose IRM it cannot price', async () => {
    const held = funded(1_002_000_000n, {
      params: paramsOf({ irm: '0x5555555555555555555555555555555555555555' }),
      totalBorrowAssets: 900_000_000n,
      totalBorrowShares: 900_000_000n * SHARES_PER_ASSET,
    });
    const base = chain(held, twoSecondBlocks(1_000n));
    const reader = createBlueReferenceReader(held.params.id, base as never, BASE_CHAIN_ID);

    await expect(reader.readLatest()).rejects.toBeInstanceOf(UnsupportedBlueMarketIrmError);
  });

  test('reads neither the oracle price nor any position, so neither can fail a checkpoint', async () => {
    const base = chain(funded(1_002_000_000n), twoSecondBlocks(1_000n));
    const reader = createBlueReferenceReader(marketId, base as never, BASE_CHAIN_ID);

    await expect(
      base.readContract({ address: ORACLE, functionName: 'price', blockNumber: 1_000n }),
    ).rejects.toThrow('unexpected read price');
    await expect(
      base.readContract({ address: BLUE, functionName: 'position', blockNumber: 1_000n }),
    ).rejects.toThrow('unexpected read position');
    base.readContract.mockClear();

    expect(await reader.readLatest()).toMatchObject({
      supplyAssetsPerWadShares: funded(1_002_000_000n).toSupplyAssets(WAD),
    });
    expect(base.readContract.mock.calls.map(([read]) => [read.address, read.functionName])).toEqual(
      [
        [BLUE, 'idToMarketParams'],
        [BLUE, 'market'],
      ],
    );
  });

  test('refuses market state updated after the block it was read at', async () => {
    const reader = createBlueReferenceReader(
      marketId,
      chain(
        funded(1_000_000_000n, { lastUpdate: LAST_UPDATE + 2_001n }),
        twoSecondBlocks(1_000n),
      ) as never,
      BASE_CHAIN_ID,
    );

    await expect(reader.readLatest()).rejects.toMatchObject({ operation: 'reference-checkpoint' });
  });

  test('refuses market params that do not hash to the configured market ID', async () => {
    const other = funded(1_002_000_000n, {
      params: paramsOf({ lltv: 770_000_000_000_000_000n }),
    });
    const reader = createBlueReferenceReader(
      marketId,
      chain(other, twoSecondBlocks(1_000n)) as never,
      BASE_CHAIN_ID,
    );

    const error: unknown = await reader.readLatest().catch((value) => value);

    expect(error).toBeInstanceOf(ReferenceAdapterError);
    expect(error).toMatchObject({ operation: 'reference-checkpoint' });
  });

  test('passes a failed market read through instead of pricing without it', async () => {
    const boom = new Error('archive unavailable');
    const base = chain(funded(1_002_000_000n), twoSecondBlocks(1_000n));
    base.readContract.mockImplementation(async ({ functionName }: Read) => {
      if (functionName === 'market') throw boom;
      return [params.loanToken, params.collateralToken, params.oracle, params.irm, params.lltv];
    });
    const reader = createBlueReferenceReader(marketId, base as never, BASE_CHAIN_ID);

    await expect(reader.readLatest()).rejects.toBe(boom);
  });

  test('locates the block at or before the requested timestamp', async () => {
    const base = chain(funded(1_000_000_000n), twoSecondBlocks(1_000n));
    const reader = createBlueReferenceReader(marketId, base as never, BASE_CHAIN_ID);

    // Blocks are two seconds apart, so a target one second past block 500 resolves back to it.
    expect(await reader.readAtOrBefore(LAST_UPDATE + 1_001n, head)).toMatchObject({
      blockNumber: 500n,
    });
    expect(await reader.readAtOrBefore(LAST_UPDATE + 1_000n, head)).toMatchObject({
      blockNumber: 500n,
    });
    expect(base.readContract).toHaveBeenLastCalledWith(
      expect.objectContaining({ args: [marketId], blockNumber: 500n }),
    );
  });

  test('searches from the given head without reading a newer latest block', async () => {
    const readers = chain(funded(1_000_000_000n), twoSecondBlocks(2_000n));
    const getBlock = vi.spyOn(readers, 'getBlock');
    const reader = createBlueReferenceReader(marketId, readers as never, BASE_CHAIN_ID);

    expect(await reader.readAtOrBefore(LAST_UPDATE + 3_000n, head)).toMatchObject({
      blockNumber: 1_000n,
    });
    expect(getBlock).not.toHaveBeenCalledWith({ blockTag: 'latest' });
  });

  test('rejects a target older than the chain instead of reading genesis state', async () => {
    const base = chain(funded(1_000_000_000n), twoSecondBlocks(1_000n));
    const reader = createBlueReferenceReader(marketId, base as never, BASE_CHAIN_ID);

    await expect(reader.readAtOrBefore(LAST_UPDATE - 1n, head)).rejects.toMatchObject({
      operation: 'reference-history',
    });
    expect(base.readContract).not.toHaveBeenCalled();
  });

  test('rejects a provider whose latest block carries no number', async () => {
    const reader = createBlueReferenceReader(
      marketId,
      { getBlock: async () => ({ number: null, timestamp: 0n }) } as never,
      BASE_CHAIN_ID,
    );

    await expect(reader.readLatest()).rejects.toMatchObject({ operation: 'latest-block' });
  });
});
