import type { CacheSchema } from '@morpho-org/viem-dlc/transports/cache';
import type { Address, Chain, Client, ContractEventArgsFromTopics, Hex, Transport } from 'viem';

import { getLogs2 } from '@morpho-org/viem-dlc/actions';
import { LruStore } from '@morpho-org/viem-dlc/stores';
import { cache, createSimpleInvalidation } from '@morpho-org/viem-dlc/transports/cache';
import { BlueFallbackRollingAbi } from '@repo/contracts';
import { blocksFor } from '@repo/kit';
import { tryCatch } from '@repo/utils';
import {
  createPublicClient,
  encodeAbiParameters,
  getAbiItem,
  isAddressEqual,
  keccak256,
  parseAbiParameters,
} from 'viem';
import { getBlock, getBlockNumber } from 'viem/actions';

type ConfigsClient = Client<Transport, Chain, undefined, CacheSchema>;

type RollingDeployment = Readonly<{ address: Address; fromBlock: bigint }>;

type SetConfigArgs = ContractEventArgsFromTopics<typeof BlueFallbackRollingAbi, 'SetConfig'>;

/** The parameters a `SetConfig` commits to; {@link configIdOf} hashes them as the contract does. */
export type RollingConfig = Readonly<Omit<SetConfigArgs, 'caller' | 'user' | 'enabled'>>;

/** One config whose latest `SetConfig` on `deployment` enabled it for `user`. */
export type OptedIn = Readonly<{
  deployment: Address;
  user: Address;
  configId: Hex;
  config: RollingConfig;
}>;

type ConfigsRead =
  | Readonly<{
      coverage: 'complete';
      configs: readonly OptedIn[];
      /** Every Midnight Market an enabled `SetConfig` named, lowercased, including since-disabled ones. */
      markets: readonly Hex[];
      /** Every matching `SetConfig` the scan replayed, so log churn shows even when few configs stay enabled. */
      events: number;
      basis: Readonly<{ block: number; blockHash: Hex }>;
    }>
  | Readonly<{
      coverage: 'failed';
      reason: 'finality_lag' | 'behind' | 'scan' | 'reorg';
      error?: Error;
    }>;

const SET_CONFIG = getAbiItem({ abi: BlueFallbackRollingAbi, name: 'SetConfig' });

const CONFIG_ID_PARAMETERS = parseAbiParameters(
  'bytes32, bytes32, uint256, uint256, uint256, uint256, uint256',
);

/** Bins near the tip are refetched on every scan; see {@link readConfigs} for why this must exceed finality lag. */
const UNFINALIZED_REFETCH_MS = 2 * 60 * 60 * 1000;
const BIN_BLOCKS = 100_000;

export const configIdOf = (config: RollingConfig): Hex =>
  keccak256(
    encodeAbiParameters(CONFIG_ID_PARAMETERS, [
      config.midnightId,
      config.blueId,
      config.start,
      config.end,
      config.incentiveAtStart,
      config.incentiveAtEnd,
      config.minRollableAssets,
    ]),
  );

/** The key {@link readConfigs} folds by: one config on two deployments is two authorizations. */
export const configKey = (deployment: Address, user: Address, configId: Hex) =>
  `${deployment.toLowerCase()}:${user.toLowerCase()}:${configId.toLowerCase()}`;

/**
 * A client whose `eth_getLogs` goes through viem-dlc's in-memory `cache` transport. Bins within
 * {@link UNFINALIZED_REFETCH_MS} of the tip when fetched are refetched on every scan, so only
 * finalized history is ever served from the cache.
 */
export const createConfigsClient = ({ chain, transport }: { chain: Chain; transport: Transport }) =>
  createPublicClient({
    chain,
    transport: cache(transport, [
      {
        binSize: BIN_BLOCKS,
        store: new LruStore({ maxBytes: 64_000_000 }),
        invalidationStrategy: createSimpleInvalidation(0, 31, unfinalizedBlocks(chain)),
      },
      { maxBlockRange: BIN_BLOCKS },
      { retryCount: 3, retryDelay: 1_000, blockTimestamp: false },
      { maxBytes: 8_192 },
      { maxRequestsPerSecond: 10, maxBurstRequests: 5, maxConcurrentRequests: 5 },
    ]),
  }) satisfies ConfigsClient;

const unfinalizedBlocks = (chain: Pick<Chain, 'id'>) => blocksFor(UNFINALIZED_REFETCH_MS, chain);

type SetConfigLog = Readonly<{
  address: Address;
  blockNumber: bigint;
  transactionIndex: number;
  logIndex: number;
  args: SetConfigArgs;
}>;

const byChainOrder = (left: SetConfigLog, right: SetConfigLog) =>
  left.blockNumber !== right.blockNumber
    ? left.blockNumber < right.blockNumber
      ? -1
      : 1
    : left.transactionIndex !== right.transactionIndex
      ? left.transactionIndex - right.transactionIndex
      : left.logIndex - right.logIndex;

/**
 * The latest `enabled` per `(deployment, user, configId)`, keeping only the enabled ones, and every
 * market any of them was ever enabled for.
 */
const foldLatest = (logs: readonly SetConfigLog[]) => {
  const latest = new Map<string, OptedIn | undefined>();
  const markets = new Set<Hex>();
  for (const log of logs.toSorted(byChainOrder)) {
    const { caller: _, user, enabled, ...config } = log.args;
    const configId = configIdOf(config);
    if (enabled) markets.add(config.midnightId.toLowerCase() as Hex);
    latest.set(
      configKey(log.address, user, configId),
      enabled ? { deployment: log.address, user, configId, config } : undefined,
    );
  }
  return {
    configs: [...latest.values()].filter((optedIn) => optedIn !== undefined),
    markets: [...markets],
  };
};

const scanDeployment = async (
  client: ConfigsClient,
  deployment: RollingDeployment,
  {
    blueMarkets,
    borrowers,
    toBlock,
  }: { blueMarkets: readonly Hex[]; borrowers: readonly Address[] | undefined; toBlock: bigint },
): Promise<SetConfigLog[]> => {
  if (deployment.fromBlock > toBlock) return [];
  const logs = await getLogs2(client, {
    address: deployment.address,
    event: SET_CONFIG,
    args: { blueId: [...blueMarkets] },
    strict: true,
    fromBlock: deployment.fromBlock,
    toBlock,
  });
  return logs.flatMap((log) =>
    isAddressEqual(log.address, deployment.address) &&
    blueMarkets.some((blueId) => blueId.toLowerCase() === log.args.blueId.toLowerCase()) &&
    (borrowers === undefined ||
      borrowers.some((borrower) => isAddressEqual(borrower, log.args.user)))
      ? [
          {
            address: deployment.address,
            blockNumber: log.blockNumber,
            transactionIndex: log.transactionIndex,
            logIndex: log.logIndex,
            args: log.args,
          },
        ]
      : [],
  );
};

/**
 * Complete or failed, never partial: a failed chunk, a node behind `head`, finality lagging past the
 * cache's refetch window, or a reorged `head` fails the read. Given `borrowers`, it reads only their
 * `SetConfig`s, so its configs, markets and events are theirs alone.
 */
export const readConfigs = async (
  client: ConfigsClient,
  {
    deployments,
    blueMarkets,
    borrowers,
    head,
  }: {
    deployments: readonly RollingDeployment[];
    blueMarkets: readonly Hex[];
    borrowers: readonly Address[] | undefined;
    head: Readonly<{ number: number; hash: Hex }>;
  },
): Promise<ConfigsRead> => {
  const toBlock = BigInt(head.number);
  const bounds = await tryCatch(
    Promise.all([
      getBlock(client, { blockTag: 'finalized' }),
      getBlockNumber(client, { cacheTime: 0 }),
    ]),
  );
  if (bounds.error) return { coverage: 'failed', reason: 'scan', error: bounds.error };
  const [finalized, tip] = bounds.data;
  if (toBlock - finalized.number >= BigInt(unfinalizedBlocks(client.chain) / 2))
    return { coverage: 'failed', reason: 'finality_lag' };
  if (tip < toBlock) return { coverage: 'failed', reason: 'behind' };

  const scans = await tryCatch(
    Promise.all(
      deployments.map((deployment) =>
        scanDeployment(client, deployment, { blueMarkets, borrowers, toBlock }),
      ),
    ),
  );
  if (scans.error) return { coverage: 'failed', reason: 'scan', error: scans.error };

  const anchor = await tryCatch(getBlock(client, { blockNumber: toBlock }));
  if (anchor.error) return { coverage: 'failed', reason: 'scan', error: anchor.error };
  if (anchor.data.hash?.toLowerCase() !== head.hash.toLowerCase())
    return { coverage: 'failed', reason: 'reorg' };

  return {
    coverage: 'complete',
    ...foldLatest(scans.data.flat()),
    events: scans.data.reduce((count, logs) => count + logs.length, 0),
    basis: { block: head.number, blockHash: head.hash },
  };
};
