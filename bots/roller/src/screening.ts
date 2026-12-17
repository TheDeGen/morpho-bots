import type { Logger } from '@repo/kit';
import type { Address, Client } from 'viem';

import { SanctionsOracleAbi } from '@repo/contracts';
import { tryCatch } from '@repo/utils';
import { createPublicClient, getAddress, http, isAddress, isAddressEqual } from 'viem';
import { getChainId, getCode, readContract } from 'viem/actions';
import { mainnet } from 'viem/chains';
import { z } from 'zod';

import { SetupMismatchError } from './errors';
import { failureCode } from './failure';

/** @see https://docs.hypernative.xyz/hypernative-product-docs/developers/screener/address-reputation/get-address-reputation-1 */
const REPUTATION_URL = 'https://api.hypernative.xyz/screener/reputation';
const HYPERNATIVE_TIMEOUT_MS = 5_000;
/** Chainalysis's sanctions oracle on Ethereum mainnet; other chains deploy it at other addresses. */
const SANCTIONS_ORACLE = getAddress('0x40C57923924B5c5c5455c48D93317139ADDaC8fb');
const ORACLE_TIMEOUT_MS = 3_000;
/** How long a verdict is valid, from when its screen started. */
const VERDICT_MS = 5 * 60_000;
/** Validity a verdict must have left to be reused: a 10 s preparation and four Ethereum blocks. */
const REUSE_MARGIN_MS = 60_000;

const reputationSchema = z.object({
  data: z.array(
    z.object({
      address: z.string(),
      policyId: z.string().optional(),
      recommendation: z.enum(['Approve', 'Deny']),
    }),
  ),
});

/** Why Hypernative gave no verdict, as a class and a status, never its body. */
type HypernativeFailure = Readonly<{
  failure: 'auth' | 'policy' | 'status' | 'unreadable' | 'timeout' | 'network';
  status?: number;
}>;

type Verdict = Readonly<{
  verdict: 'approved' | 'blocked';
  source: 'blocklist' | 'hypernative' | 'oracle';
}>;

/** A screen's outcome: a verdict and its source, or none when neither source answered. */
export type ScreenResult =
  | (Verdict & Readonly<{ hypernative?: HypernativeFailure }>)
  | Readonly<{ verdict: 'unknown'; hypernative: HypernativeFailure; oracle: string }>;

type ScreenerDeps = Readonly<{
  clientId: string;
  clientSecret: string;
  /** The Hypernative screener policy screens run under, in lowercase. */
  policyId: string;
  /** Borrowers blocked before any source is asked. */
  blocklist: readonly Address[];
  /** Rejects when the oracle cannot be read, so a dark oracle is never read as clean. */
  isSanctioned: (user: Address) => Promise<boolean>;
  fetch?: typeof fetch;
}>;

const askHypernative = async (
  user: Address,
  deps: ScreenerDeps,
): Promise<Readonly<{ recommendation: 'Approve' | 'Deny' }> | HypernativeFailure> => {
  const response = await tryCatch(
    (deps.fetch ?? fetch)(REPUTATION_URL, {
      method: 'POST',
      redirect: 'error',
      headers: {
        'Content-Type': 'application/json',
        'x-client-id': deps.clientId,
        'x-client-secret': deps.clientSecret,
      },
      body: JSON.stringify({ addresses: [user], screenerPolicyId: deps.policyId }),
      signal: AbortSignal.timeout(HYPERNATIVE_TIMEOUT_MS),
    }),
  );
  if (response.error)
    return { failure: response.error.name === 'TimeoutError' ? 'timeout' : 'network' };
  const { status } = response.data;
  if (status === 401 || status === 403) return { failure: 'auth', status };
  if (!response.data.ok) return { failure: 'status', status };
  const body = await tryCatch(response.data.json());
  const entry = reputationSchema
    .safeParse(body.data)
    .data?.data.find((item) => isAddress(item.address) && isAddressEqual(item.address, user));
  if (!entry) return { failure: 'unreadable', status };
  if (entry.policyId?.toLowerCase() !== deps.policyId) return { failure: 'policy', status };
  return { recommendation: entry.recommendation };
};

/**
 * Screens a borrower: the blocklist blocks first, then Hypernative decides under the configured
 * policy, and whenever it gives no verdict the sanctions oracle does. Never throws; neither source
 * answering is `unknown`, which authorizes nothing.
 */
export const createScreener =
  (deps: ScreenerDeps) =>
  async (user: Address): Promise<ScreenResult> => {
    if (deps.blocklist.some((listed) => isAddressEqual(listed, user)))
      return { verdict: 'blocked', source: 'blocklist' };
    const reputation = await askHypernative(user, deps);
    if ('recommendation' in reputation)
      return {
        verdict: reputation.recommendation === 'Approve' ? 'approved' : 'blocked',
        source: 'hypernative',
      };
    const sanctioned = await tryCatch(deps.isSanctioned(user));
    if (sanctioned.error)
      return { verdict: 'unknown', hypernative: reputation, oracle: failureCode(sanctioned.error) };
    return {
      verdict: sanctioned.data ? 'blocked' : 'approved',
      source: 'oracle',
      hypernative: reputation,
    };
  };

/** A client for the oracle alone, bounded to one try within its timeout. */
export const sanctionsOracleClient = (rpcUrl: string) =>
  createPublicClient({
    chain: mainnet,
    transport: http(rpcUrl, { timeout: ORACLE_TIMEOUT_MS, retryCount: 0 }),
  });

/**
 * Refuses an endpoint that does not serve Ethereum mainnet, or a chain where the oracle holds no
 * code, since either would read another contract or none.
 * @throws SetupMismatchError
 */
export const checkSanctionsOracle = async (client: Client) => {
  const chainId = await getChainId(client);
  if (chainId !== mainnet.id)
    throw new SetupMismatchError(`MAINNET_RPC_URL serves chain ${chainId}, not Ethereum mainnet`);
  const code = await getCode(client, { address: SANCTIONS_ORACLE });
  if (code === undefined || code === '0x')
    throw new SetupMismatchError('the sanctions oracle holds no code on Ethereum mainnet');
};

/**
 * Refuses to start on an endpoint proven not to serve the oracle. One unreachable at startup does
 * not stop the bot, so an outage of this endpoint alone never keeps the kernel from starting or
 * recovering its nonces; {@link isSanctionedOn} checks it before its first read instead.
 * @throws SetupMismatchError
 */
export const checkSanctionsOracleAtStart = async (client: Client, logger: Logger) => {
  const checked = await tryCatch(checkSanctionsOracle(client));
  if (checked.error instanceof SetupMismatchError) throw checked.error;
  if (checked.error)
    logger.error('screening.oracle_unchecked', { code: failureCode(checked.error) });
};

/**
 * Reads `isSanctioned` through `client` only once {@link checkSanctionsOracle} has passed on it, so
 * an endpoint unreachable at startup is still checked before the oracle decides anything.
 */
export const isSanctionedOn = (client: Client) => {
  let checked: Promise<void> | undefined;
  return async (user: Address) => {
    checked ??= checkSanctionsOracle(client).catch((error: unknown) => {
      checked = undefined;
      throw error;
    });
    await checked;
    return readContract(client, {
      address: SANCTIONS_ORACLE,
      abi: SanctionsOracleAbi,
      functionName: 'isSanctioned',
      args: [user],
    });
  };
};

/** Hypernative failures logged as routine, at warning: an outage the oracle covers. */
const isRoutine = ({ failure, status }: HypernativeFailure) =>
  failure === 'unreadable' ||
  failure === 'timeout' ||
  failure === 'network' ||
  (failure === 'status' && (status === 400 || status === 429 || (status ?? 0) >= 500));

const logScreen = (logger: Logger, user: Address, result: ScreenResult) => {
  const { hypernative } = result;
  const why = hypernative && {
    hypernative: hypernative.failure,
    ...(hypernative.status !== undefined && { status: hypernative.status }),
  };
  if (result.verdict === 'unknown')
    return logger.error('screening.unknown', { user, ...why, oracle: result.oracle });
  const degraded = hypernative !== undefined;
  const unexpected = degraded && !isRoutine(hypernative);
  const level = unexpected ? 'error' : degraded || result.verdict === 'blocked' ? 'warn' : 'info';
  logger[level]('screening.verdict', {
    user,
    verdict: result.verdict,
    source: result.source,
    ...why,
  });
};

type CachedVerdict = Readonly<{ verdict: Verdict['verdict']; expiry: number }>;

/** A verdict as {@link createCachedScreener} answers it, reusable until `expiry`, or none. */
type CachedScreen = CachedVerdict | Readonly<{ verdict: 'unknown' }>;

/**
 * Screens through `screen`, logging each screen, and reuses a verdict while more than
 * {@link REUSE_MARGIN_MS} of its {@link VERDICT_MS} is left, so a roll prepared on it has time to
 * land; no verdict is ever reused. Callers asking about a borrower already being screened share
 * that screen, so two answers about one borrower never race for the cache. `blocked` tells whether
 * the borrower's latest verdict blocks them, whatever an earlier one approved.
 */
export const createCachedScreener = (
  screen: ReturnType<typeof createScreener>,
  { now, logger }: Readonly<{ now: () => number; logger: Logger }>,
) => {
  const verdicts = new Map<string, CachedVerdict>();
  const screening = new Map<string, Promise<CachedScreen>>();
  const screenNow = async (user: Address, key: string): Promise<CachedScreen> => {
    const startedAt = now();
    const result = await screen(user);
    logScreen(logger, user, result);
    if (result.verdict === 'unknown') return result;
    const verdict = { verdict: result.verdict, expiry: startedAt + VERDICT_MS };
    verdicts.set(key, verdict);
    return verdict;
  };
  return {
    screen: async (user: Address): Promise<CachedScreen> => {
      const key = user.toLowerCase();
      const kept = verdicts.get(key);
      if (kept && kept.expiry - REUSE_MARGIN_MS > now()) return kept;
      const pending =
        screening.get(key) ?? screenNow(user, key).finally(() => screening.delete(key));
      screening.set(key, pending);
      return pending;
    },
    blocked: (user: Address) => verdicts.get(user.toLowerCase())?.verdict === 'blocked',
  };
};
