import type { KernelSettings, Logger, LogLevel, RpcEndpoint, RpcEndpoints } from '@repo/kit';
import type { Address, Chain, Client, Hex } from 'viem';

import { getChainAddress } from '@morpho-org/blue-sdk';
import { getDeploymentBlockNumber } from '@morpho-org/viem-dlc/actions';
import { BlueFallbackRollingAbi, MorphoAbi } from '@repo/contracts';
import {
  base,
  blocksFor,
  ethereum,
  parseKernelSettings,
  rpcEndpointFetchOptions,
  rpcEndpointsFromEnvironment,
  rpcFailureCode,
} from '@repo/kit';
import { tryCatch } from '@repo/utils';
import {
  createPublicClient,
  erc20Abi,
  getAddress,
  http,
  isAddress,
  isAddressEqual,
  isHex,
  keccak256,
  maxUint128,
  maxUint8,
  parseUnits,
  size,
  zeroAddress,
} from 'viem';
import { getChainId, getCode, readContract } from 'viem/actions';

import { InvalidConfigError, SetupMismatchError } from './errors';

/** How long a sent roll may wait for inclusion before the kernel re-bids it. */
export const STUCK_MS = 8_000;
const BACKOFF_BASE_MS = 4_000;
const BACKOFF_MAX_MS = 64_000;
/** One try each, so an endpoint that hangs delays the start by this much and no more. */
const RPC_CHAIN_TIMEOUT_MS = 5_000;

type ChainConfig = Readonly<{ chain: Chain; midnight: Address; blue: Address }>;

const chainConfig = (chain: Chain): ChainConfig => ({
  chain,
  midnight: getAddress(getChainAddress(chain.id, 'midnight')),
  blue: getAddress(getChainAddress(chain.id, 'blue')),
});

const CHAIN_MAP: Readonly<Record<number, ChainConfig>> = {
  [base.id]: chainConfig(base),
  [ethereum.id]: chainConfig(ethereum),
};

const LOG_LEVELS = ['debug', 'info', 'warn', 'error'] as const;
const PRIVATE_KEY_HEX_LENGTH = 66;
const MAX_SCHEDULE_MINUTES = 24 * 60;
const SECONDS_PER_MINUTE = 60;
const HASH_BYTES = 32;
const UUID = /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i;
const DEFAULT_MORPHO_API_URL = 'https://api.morpho.org';

/**
 * A configured `BlueFallbackRolling` deployment and the `keccak256` of its runtime code, which
 * {@link checkSetup} requires the chain to match.
 */
type Deployment = Readonly<{ address: Address; codeHash: Hex }>;

/** A deployment {@link checkSetup} found on the chain, with the block its code appeared at. */
type LocatedDeployment = Deployment & Readonly<{ fromBlock: bigint }>;

/** The smallest debt the bot rolls in a loan token, in the token's smallest unit. */
type MinDebt = Readonly<{ loanToken: Address; assets: bigint }>;

/**
 * A {@link Config} whose deployments {@link checkSetup} has located, and whose floor it has converted
 * into each configured Blue Market's loan token, as the bot runs on.
 */
export type CheckedConfig = Omit<Config, 'deployments'> &
  Readonly<{ deployments: readonly LocatedDeployment[]; minDebts: readonly MinDebt[] }>;

export type Config = Readonly<{
  chainId: number;
  chain: Chain;
  midnight: Address;
  blue: Address;
  endpoints: RpcEndpoints;
  deployments: readonly Deployment[];
  blueMarkets: readonly Hex[];
  /** The only borrowers whose configs the bot reads; `undefined` reads every borrower's. */
  borrowers: readonly Address[] | undefined;
  schedule: Schedule;
  /** The floor in whole loan-token units, as a decimal string: `1` is 1 USDC, `0` rolls any debt. */
  minDebt: string;
  morphoApiUrl: string;
  morphoApiKey: string | undefined;
  /**
   * Hypernative's API key and screener policy, the incident blocklist that blocks before it, and the
   * Ethereum mainnet RPC the sanctions oracle is read through.
   */
  screening: Readonly<{
    clientId: string;
    clientSecret: string;
    policyId: string;
    blocklist: readonly Address[];
    mainnetRpcUrl: string;
  }>;
  backoff: Readonly<{ baseBlocks: number; maxBlocks: number }>;
  privateKey: Hex;
  kernel: KernelSettings;
  logLevel: LogLevel;
}>;

/**
 * When rolling starts and when the warning and the page read, in seconds before maturity: the page
 * at 0 reads at the residual's block.
 */
type Schedule = Readonly<{ leadSeconds: number; warnSeconds: number; pageSeconds: number }>;

type Env = Record<string, string | undefined>;

const required = (env: Env, name: string) => {
  const value = env[name]?.trim();
  if (!value) throw new InvalidConfigError(`Missing required env var: ${name}`);
  return value;
};

const listOf = (env: Env, name: string) => {
  const parts = required(env, name)
    .split(',')
    .map((part) => part.trim());
  if (parts.some((part) => part.length === 0))
    throw new InvalidConfigError(`${name} must not contain empty entries`);
  return parts;
};

const isLogLevel = (value: string): value is LogLevel =>
  (LOG_LEVELS as readonly string[]).includes(value);

const parseDeployment = (entry: string): Deployment => {
  const [address, codeHash, ...rest] = entry.split(':');
  if (rest.length > 0 || address === undefined || !isAddress(address, { strict: false }))
    throw new InvalidConfigError(`ROLLING_DEPLOYMENTS entry is not address:codeHash: ${entry}`);
  if (codeHash === undefined || !isHex(codeHash, { strict: true }) || size(codeHash) !== HASH_BYTES)
    throw new InvalidConfigError(`ROLLING_DEPLOYMENTS entry has no 32-byte code hash: ${entry}`);
  return { address: getAddress(address), codeHash: codeHash.toLowerCase() as Hex };
};

const parseDeployments = (env: Env) => {
  const deployments = listOf(env, 'ROLLING_DEPLOYMENTS').map(parseDeployment);
  const distinct = new Set(deployments.map(({ address }) => address));
  if (distinct.size !== deployments.length)
    throw new InvalidConfigError('ROLLING_DEPLOYMENTS lists a deployment twice');
  return deployments;
};

const parseBlueMarkets = (env: Env) => {
  const ids = listOf(env, 'ROLLING_BLUE_MARKETS').map((id) => {
    if (!isHex(id, { strict: true }) || size(id) !== HASH_BYTES)
      throw new InvalidConfigError(`ROLLING_BLUE_MARKETS entry is not a 32-byte id: ${id}`);
    return id.toLowerCase() as Hex;
  });
  if (new Set(ids).size !== ids.length)
    throw new InvalidConfigError('ROLLING_BLUE_MARKETS lists a market twice');
  return ids;
};

const parseBorrowers = (env: Env) => {
  if (env.ROLLING_BORROWERS === undefined) return undefined;
  if (!env.ROLLING_BORROWERS.trim())
    throw new InvalidConfigError('ROLLING_BORROWERS is set but names no borrower');
  const borrowers = listOf(env, 'ROLLING_BORROWERS').map((entry) => {
    if (!isAddress(entry))
      throw new InvalidConfigError(
        `ROLLING_BORROWERS entry is not a checksummed or lowercase address: ${entry}`,
      );
    return getAddress(entry);
  });
  return [...new Set(borrowers)];
};

const minutesOf = (env: Env, name: string) => {
  const raw = required(env, name);
  if (!/^\d+$/.test(raw)) throw new InvalidConfigError(`${name} must be a whole number of minutes`);
  const minutes = Number(raw);
  if (minutes > MAX_SCHEDULE_MINUTES)
    throw new InvalidConfigError(`${name} must be at most ${MAX_SCHEDULE_MINUTES} minutes`);
  return minutes * SECONDS_PER_MINUTE;
};

const parseSchedule = (env: Env): Schedule => {
  const leadSeconds = minutesOf(env, 'ROLLING_LEAD_MINUTES');
  const warnSeconds = minutesOf(env, 'ROLLING_WARN_MINUTES');
  const pageSeconds = minutesOf(env, 'ROLLING_PAGE_MINUTES');
  if (pageSeconds >= leadSeconds)
    throw new InvalidConfigError('ROLLING_PAGE_MINUTES must be below ROLLING_LEAD_MINUTES');
  if (warnSeconds <= leadSeconds)
    throw new InvalidConfigError('ROLLING_WARN_MINUTES must be above ROLLING_LEAD_MINUTES');
  return { leadSeconds, warnSeconds, pageSeconds };
};

const parseMinDebt = (env: Env) => {
  const minDebt = required(env, 'ROLLING_MIN_DEBT');
  if (!/^\d+(\.\d+)?$/.test(minDebt))
    throw new InvalidConfigError('ROLLING_MIN_DEBT must be a decimal number of loan-token units');
  return minDebt;
};

const parseApiUrl = (env: Env) => {
  const raw = env.MORPHO_API_URL?.trim() || DEFAULT_MORPHO_API_URL;
  const parsed = tryCatch(() => new URL(raw));
  if (parsed.error) throw new InvalidConfigError('MORPHO_API_URL is not a valid URL');
  if (parsed.data.protocol !== 'https:')
    throw new InvalidConfigError('MORPHO_API_URL must use https');
  return raw.replace(/\/+$/, '');
};

/** Its errors never echo a value: the policy and the list are private to the runtime secret. */
const parsePolicyId = (env: Env) => {
  const policyId = required(env, 'HYPERNATIVE_POLICY_ID');
  if (!UUID.test(policyId)) throw new InvalidConfigError('HYPERNATIVE_POLICY_ID must be a UUID');
  return policyId.toLowerCase();
};

const parseIncidentBlocklist = (env: Env) =>
  listOf(env, 'INCIDENT_BLOCKLIST').map((entry) => {
    if (!isAddress(entry))
      throw new InvalidConfigError(
        'INCIDENT_BLOCKLIST entry is not a checksummed or lowercase address',
      );
    return getAddress(entry);
  });

/** A plaintext endpoint would carry any key in its URL in the clear. */
const parseMainnetRpcUrl = (env: Env) => {
  const url = required(env, 'MAINNET_RPC_URL');
  if (!URL.canParse(url) || new URL(url).protocol !== 'https:')
    throw new InvalidConfigError('MAINNET_RPC_URL must be an https URL');
  return url;
};

const parsePrivateKey = (env: Env) => {
  const privateKey = required(env, 'ROLLER_PRIVATE_KEY');
  if (!isHex(privateKey, { strict: true }) || privateKey.length !== PRIVATE_KEY_HEX_LENGTH)
    throw new InvalidConfigError('ROLLER_PRIVATE_KEY must be a 0x-prefixed 32-byte hex string');
  return privateKey;
};

/**
 * Reads the env into a {@link Config}, refusing anything missing, malformed or ambiguous. Onchain
 * checks are {@link checkSetup}'s.
 */
export const loadConfig = (env: Env = process.env): Config => {
  const chainIdRaw = required(env, 'CHAIN_ID');
  if (!/^\d+$/.test(chainIdRaw))
    throw new InvalidConfigError(`CHAIN_ID must be a positive integer, got: ${chainIdRaw}`);
  const chainId = Number(chainIdRaw);
  const chainConfig = CHAIN_MAP[chainId];
  if (!chainConfig)
    throw new InvalidConfigError(
      `Unsupported CHAIN_ID ${chainId}; supported chain ids: ${Object.keys(CHAIN_MAP).join(', ')}`,
    );
  if (!env.RPC_PROVIDERS?.trim()) required(env, 'RPC_URL');
  const logLevel = env.LOG_LEVEL?.trim() || 'info';
  if (!isLogLevel(logLevel))
    throw new InvalidConfigError(`LOG_LEVEL must be one of ${LOG_LEVELS.join(', ')}`);
  const { chain } = chainConfig;
  return {
    chainId,
    chain,
    midnight: chainConfig.midnight,
    blue: chainConfig.blue,
    endpoints: rpcEndpointsFromEnvironment(chain, env, { role: 'relay' }),
    deployments: parseDeployments(env),
    blueMarkets: parseBlueMarkets(env),
    borrowers: parseBorrowers(env),
    schedule: parseSchedule(env),
    minDebt: parseMinDebt(env),
    morphoApiUrl: parseApiUrl(env),
    morphoApiKey: env.MORPHO_API_KEY?.trim() || undefined,
    screening: {
      clientId: required(env, 'HYPERNATIVE_CLIENT_ID'),
      clientSecret: required(env, 'HYPERNATIVE_CLIENT_SECRET'),
      policyId: parsePolicyId(env),
      blocklist: parseIncidentBlocklist(env),
      mainnetRpcUrl: parseMainnetRpcUrl(env),
    },
    backoff: {
      baseBlocks: blocksFor(BACKOFF_BASE_MS, chain),
      maxBlocks: blocksFor(BACKOFF_MAX_MS, chain),
    },
    privateKey: parsePrivateKey(env),
    kernel: parseKernelSettings(env, chain, { spendBounds: 'configured' }),
    logLevel,
  };
};

const rpcProbeLabel = (position: 'primary' | 'fallback', endpoint: RpcEndpoint) => {
  if (endpoint.request?.headers !== undefined) return `${position}:${endpoint.source.kind}`;
  return position === 'primary' ? 'RPC_URL' : 'RPC_URL_FALLBACK';
};

/**
 * Refuses an endpoint that answers `eth_chainId` with another chain than `CHAIN_ID`, and a primary
 * that does not answer, since only it broadcasts. A fallback that does not answer is left out of the
 * run until the next start, so the run never reads through an endpoint it could not check. Logs use
 * the URL setting in URL mode and endpoint position/provider in named mode, never the URL.
 */
export const checkRpcChains = async (
  config: Config,
  logger: Pick<Logger, 'warn' | 'error'>,
  connect: (endpoint: RpcEndpoint) => Client = (endpoint) =>
    createPublicClient({
      transport: http(endpoint.url, {
        timeout: RPC_CHAIN_TIMEOUT_MS,
        retryCount: 0,
        fetchOptions: rpcEndpointFetchOptions(endpoint),
      }),
    }),
): Promise<Config> => {
  const probe = async (position: 'primary' | 'fallback', endpoint: RpcEndpoint) => {
    const label = rpcProbeLabel(position, endpoint);
    const served = await tryCatch(getChainId(connect(endpoint)));
    if (served.error)
      logger.warn('rpc.chain_unchecked', { endpoint: label, code: rpcFailureCode(served.error) });
    else if (served.data !== config.chainId) {
      logger.error('rpc.chain_mismatch', { endpoint: label, servedChainId: served.data });
      throw new SetupMismatchError(
        `${label} serves chain ${served.data}, not CHAIN_ID ${config.chainId}`,
      );
    }
    return served.error;
  };
  const [primary, fallback] = config.endpoints;
  const primaryFailure = await probe('primary', primary);
  if (primaryFailure) throw primaryFailure;
  if (fallback === undefined) return config;
  const fallbackFailure = await probe('fallback', fallback);
  return fallbackFailure ? { ...config, endpoints: [primary] } : config;
};

const checkDeployment = async (
  client: Client,
  config: Pick<Config, 'midnight' | 'blue'>,
  { address, codeHash }: Deployment,
): Promise<LocatedDeployment> => {
  const code = await getCode(client, { address });
  if (code === undefined || code === '0x')
    throw new SetupMismatchError(`deployment ${address} holds no code on this chain`);
  if (keccak256(code) !== codeHash)
    throw new SetupMismatchError(`deployment ${address} runs other code than configured`);
  const [midnight, blue] = await Promise.all([
    readContract(client, { address, abi: BlueFallbackRollingAbi, functionName: 'MIDNIGHT' }),
    readContract(client, { address, abi: BlueFallbackRollingAbi, functionName: 'BLUE' }),
  ]);
  if (!isAddressEqual(midnight, config.midnight))
    throw new SetupMismatchError(`deployment ${address} rolls out of another Midnight`);
  if (!isAddressEqual(blue, config.blue))
    throw new SetupMismatchError(`deployment ${address} rolls into another Blue`);
  const fromBlock = await getDeploymentBlockNumber(client, { address });
  if (fromBlock === null)
    throw new SetupMismatchError(`deployment ${address} has no block its code appeared at`);
  return { address, codeHash, fromBlock };
};

const checkBlueMarket = async (client: Client, blue: Address, id: Hex) => {
  const params = await readContract(client, {
    address: blue,
    abi: MorphoAbi,
    functionName: 'idToMarketParams',
    args: [id],
  });
  if (
    isAddressEqual(params.loanToken, zeroAddress) ||
    isAddressEqual(params.collateralToken, zeroAddress)
  )
    throw new SetupMismatchError(`Blue Market ${id} does not exist on this chain`);
  return params.loanToken;
};

const minDebtIn = async (client: Client, loanToken: Address, minDebt: string): Promise<MinDebt> => {
  if (!/[1-9]/.test(minDebt)) return { loanToken, assets: 0n };
  const decimals = await readContract(client, {
    address: loanToken,
    abi: erc20Abi,
    functionName: 'decimals',
  });
  if (BigInt(decimals) > maxUint8)
    throw new SetupMismatchError(`loan token ${loanToken} reports ${decimals} decimals`);
  const [, fraction = ''] = minDebt.split('.');
  if (fraction.replace(/0+$/, '').length > decimals)
    throw new InvalidConfigError(
      `ROLLING_MIN_DEBT has more decimals than loan token ${loanToken}'s ${decimals}`,
    );
  const assets = parseUnits(minDebt, decimals);
  if (assets > maxUint128)
    throw new InvalidConfigError(`ROLLING_MIN_DEBT is above any Midnight debt in ${loanToken}`);
  return { loanToken, assets };
};

/**
 * Refuses a deployment or Blue Market the chain contradicts, and locates each deployment's block by
 * binary search over `getCode`, which needs an archive RPC; a search that cannot finish throws. Reads
 * each Blue Market loan token's decimals to convert a nonzero floor, and throws when it cannot.
 */
export const checkSetup = async (client: Client, config: Config): Promise<CheckedConfig> => {
  const deployments: LocatedDeployment[] = [];
  for (const deployment of config.deployments)
    deployments.push(await checkDeployment(client, config, deployment));
  const loanTokens: Address[] = [];
  for (const id of config.blueMarkets) {
    const loanToken = await checkBlueMarket(client, config.blue, id);
    if (!loanTokens.some((token) => isAddressEqual(token, loanToken))) loanTokens.push(loanToken);
  }
  const minDebts: MinDebt[] = [];
  for (const loanToken of loanTokens)
    minDebts.push(await minDebtIn(client, loanToken, config.minDebt));
  return { ...config, deployments, minDebts };
};
