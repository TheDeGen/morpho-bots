import type { Address, Hex, RpcLog } from 'viem';

import { BlueFallbackRollingAbi } from '@repo/contracts';
import { custom, encodeAbiParameters, encodeEventTopics, numberToHex, pad, toHex } from 'viem';

import type { RollingConfig } from '../../src/discovery/configs';

export type SetConfigEvent = Readonly<{
  deployment: Address;
  user: Address;
  config: RollingConfig;
  enabled: boolean;
  block: number;
  transactionIndex?: number;
  logIndex?: number;
}>;

export const setConfigLog = (event: SetConfigEvent): RpcLog => {
  const { config } = event;
  return {
    address: event.deployment,
    topics: encodeEventTopics({
      abi: BlueFallbackRollingAbi,
      eventName: 'SetConfig',
      args: { user: event.user, midnightId: config.midnightId, blueId: config.blueId },
    }) as [Hex, ...Hex[]],
    data: encodeAbiParameters(
      [
        { type: 'address' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'uint256' },
        { type: 'bool' },
      ],
      [
        event.user,
        config.start,
        config.end,
        config.incentiveAtStart,
        config.incentiveAtEnd,
        config.minRollableAssets,
        event.enabled,
      ],
    ),
    blockNumber: numberToHex(event.block),
    blockHash: hashOf(event.block),
    transactionHash: pad(toHex(event.block * 1_000 + (event.transactionIndex ?? 0))),
    transactionIndex: numberToHex(event.transactionIndex ?? 0),
    logIndex: numberToHex(event.logIndex ?? 0),
    removed: false,
  };
};

const hashOf = (block: number, fork = 0): Hex => pad(toHex(block * 16 + fork));

type Filter = Readonly<{
  address?: Address | Address[];
  topics?: (Hex | Hex[] | null)[];
  fromBlock: Hex;
  toBlock: Hex;
}>;

const matchesTopic = (want: Hex | Hex[] | null | undefined, have: Hex | undefined) =>
  want === null ||
  want === undefined ||
  (Array.isArray(want) ? want : [want]).some(
    (topic) => topic.toLowerCase() === have?.toLowerCase(),
  );

const matches = (filter: Filter, log: RpcLog) => {
  const addresses = filter.address === undefined ? [] : [filter.address].flat();
  const block = BigInt(log.blockNumber ?? '0x0');
  return (
    (addresses.length === 0 ||
      addresses.some((address) => address.toLowerCase() === log.address.toLowerCase())) &&
    BigInt(filter.fromBlock) <= block &&
    block <= BigInt(filter.toBlock) &&
    (filter.topics ?? []).every((want, i) => matchesTopic(want, log.topics[i]))
  );
};

/**
 * An EIP-1193 node over a fixed set of logs, honouring `eth_getLogs` filters as a real node does.
 * Every field is mutable so a test can move the tip, reorg a block or fail a range.
 */
export const createFakeNode = (options: { tip: number; finalized: number; logs: RpcLog[] }) => {
  const node = {
    ...options,
    fork: 0,
    getLogsCalls: 0,
    failLogsAt: undefined as number | undefined,
  };
  const block = (number: number) => ({
    number: numberToHex(number),
    hash: hashOf(number, number > node.finalized ? node.fork : 0),
    parentHash: hashOf(number - 1),
    timestamp: numberToHex(1_790_000_000 + number),
    transactions: [],
    logsBloom: pad('0x', { size: 256 }),
    gasLimit: '0x0',
    gasUsed: '0x0',
    miner: pad('0x', { size: 20 }),
    extraData: '0x',
    difficulty: '0x0',
    size: '0x0',
    stateRoot: pad('0x'),
    receiptsRoot: pad('0x'),
    transactionsRoot: pad('0x'),
    sha3Uncles: pad('0x'),
    uncles: [],
    nonce: '0x0000000000000000',
    baseFeePerGas: '0x0',
  });
  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    const args = (params ?? []) as unknown[];
    switch (method) {
      case 'eth_chainId':
        return numberToHex(8453);
      case 'eth_blockNumber':
        return numberToHex(node.tip);
      case 'eth_getBlockByNumber': {
        const tag = args[0] as string;
        const number =
          tag === 'finalized' ? node.finalized : tag === 'latest' ? node.tip : Number(BigInt(tag));
        return number > node.tip ? null : block(number);
      }
      case 'eth_getLogs': {
        node.getLogsCalls++;
        const filter = args[0] as Filter;
        if (BigInt(filter.fromBlock) > BigInt(filter.toBlock))
          throw new Error('invalid block range: fromBlock is after toBlock');
        if (
          node.failLogsAt !== undefined &&
          BigInt(filter.fromBlock) <= BigInt(node.failLogsAt) &&
          BigInt(node.failLogsAt) <= BigInt(filter.toBlock)
        )
          throw new Error('upstream unavailable');
        return node.logs.filter((log) => matches(filter, log));
      }
      default:
        throw new Error(`fake node does not serve ${method}`);
    }
  };
  return {
    node,
    transport: custom({ request }, { retryCount: 0 }),
    headAt: (number: number) => ({ number, hash: block(number).hash }),
  };
};
