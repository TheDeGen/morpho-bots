import { blueAbi, blueAdaptiveCurveIrmAbi } from '@morpho-org/morpho-sdk/abis';
import { BlueMarket, BlueMarketParams } from '@morpho-org/morpho-sdk/entities';
import { restructure } from '@morpho-org/morpho-sdk/utils';
import { getChainAddress, MathLib } from '@morpho-org/morpho-ts';
import { blockTimeMs } from '@repo/kit';
import { type Hex, isAddressEqual } from 'viem';

import type { SupportedChainId } from '../../config/supported-chains.utils';
import type { BlockHeader } from '../provider/historical-block.utils';
import type { ReadClient } from '../provider/read-clients';
import type { BlueReferenceReader, BlueSupplyCheckpoint } from './reference-rates';

import { ReferenceAdapterError } from '../../errors';
import { findBlockAtOrBefore } from '../provider/historical-block.utils';

const WAD = MathLib.WAD;

/** Minimal historical block boundary needed by the Blue reference reader. */
export type HistoricalBlockReader = {
  /**
   * Reads the latest or one exact historical block.
   * @param parameters - Latest tag or exact block number selector.
   * @returns Block number availability and timestamp.
   * @throws When the configured provider cannot return the selected block.
   */
  getBlock(parameters: { blockTag: 'latest' } | { blockNumber: bigint }): Promise<{
    number: bigint | null;
    timestamp: bigint;
  }>;
  /** Reads one contract function at an exact block; every failure propagates. */
  readContract: ReadClient['readContract'];
};

/**
 * Creates the shared archive-backed Morpho Blue supply checkpoint reader.
 * @param referenceMarketId - Exact configured Blue Market ID.
 * @param client - Historical block and Morpho Market reader.
 * @param chainId - Configured chain, whose nominal block time seeds the historical block search.
 * @returns Latest and at-or-before checkpoint operations.
 * @throws `ReferenceAdapterError` for a null latest block, for a target older than the chain, for
 * a checkpoint whose block predates the reference market, for market state updated after its block,
 * or for market params that do not hash to the configured ID; provider errors pass through.
 * @remarks This utility performs no request until a returned operation is called. Historical
 * blocks are located by timestamp with {@link findBlockAtOrBefore}, the same routine readiness uses.
 * A checkpoint reads only the market's params and state, and its adaptive-curve rate when that is
 * its IRM: no oracle price and no position can fail it.
 */
export const createBlueReferenceReader = (
  referenceMarketId: Hex,
  client: HistoricalBlockReader,
  chainId: SupportedChainId,
): BlueReferenceReader => {
  const latestHeader = async (): Promise<BlockHeader> => {
    const block = await client.getBlock({ blockTag: 'latest' });
    if (block.number === null) throw new ReferenceAdapterError('latest-block');
    return { number: block.number, timestamp: block.timestamp };
  };
  const blue = getChainAddress(chainId, 'blue');
  const adaptiveCurveIrm = getChainAddress(chainId, 'adaptiveCurveIrm');
  const checkpoint = async (block: BlockHeader): Promise<BlueSupplyCheckpoint> => {
    const call = { args: [referenceMarketId], blockNumber: block.number } as const;
    const [paramsTuple, stateTuple] = await Promise.all([
      client.readContract({
        address: blue,
        abi: blueAbi,
        functionName: 'idToMarketParams',
        ...call,
      }),
      client.readContract({ address: blue, abi: blueAbi, functionName: 'market', ...call }),
    ]);
    const state = restructure(stateTuple, { abi: blueAbi, name: 'market', args: call.args });
    // Before creation, Blue's zeroed state and virtual shares can price like an unaccrued Market.
    // Reject that state as the readiness probe does, or the reference can annualize the whole
    // Market lifetime over the configured window and understate the rate.
    if (state.lastUpdate === 0n || state.totalSupplyShares === 0n) {
      throw new ReferenceAdapterError('reference-uninitialized');
    }
    if (state.lastUpdate > block.timestamp) throw new ReferenceAdapterError('reference-checkpoint');
    const params = new BlueMarketParams(
      restructure(paramsTuple, { abi: blueAbi, name: 'idToMarketParams', args: call.args }),
    );
    if (params.id.toLowerCase() !== referenceMarketId.toLowerCase()) {
      throw new ReferenceAdapterError('reference-checkpoint');
    }
    const rateAtTarget = isAddressEqual(params.irm, adaptiveCurveIrm)
      ? await client.readContract({
          address: adaptiveCurveIrm,
          abi: blueAdaptiveCurveIrmAbi,
          functionName: 'rateAtTarget',
          ...call,
        })
      : undefined;
    const market = new BlueMarket({ params, ...state, rateAtTarget });
    const accrued = market.accrueInterest(block.timestamp);
    return {
      blockNumber: block.number,
      timestamp: block.timestamp,
      supplyAssetsPerWadShares: accrued.toSupplyAssets(WAD),
    };
  };
  return {
    readLatest: async () => checkpoint(await latestHeader()),
    readAtOrBefore: async (target, head) => {
      const block = await findBlockAtOrBefore({
        latest: { number: head.blockNumber, timestamp: head.timestamp },
        target,
        getBlock: (blockNumber) => client.getBlock({ blockNumber }),
        blockTimeMs: blockTimeMs(chainId),
      });
      if (block === undefined) throw new ReferenceAdapterError('reference-history');
      return checkpoint(block);
    },
  };
};
