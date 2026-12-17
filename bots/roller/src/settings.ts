import type { Address, Hex } from 'viem';

import { TRANSACTION_KERNEL_RESERVATIONS } from '@repo/kit';
import { getAddress, isAddress, isHex, maxUint128, size } from 'viem';
import { z } from 'zod';

import type { CheckedConfig } from './config';

import { InvalidSettingsError } from './errors';

/**
 * The positions read authorizes rolls for a few kernel polls, so a dark RPC stops them within
 * seconds; the configs rescan runs every few minutes and holds through one slow scan.
 */
const TIMING = {
  configsEveryMs: 3 * 60_000,
  configsValidMs: 10 * 60_000,
  positionsValidMs: 15_000,
  reportsEveryMs: 30_000,
};
/** How long a failed listing read may serve the last good one: past three configs reads. */
const LISTING_MAX_AGE_MS = 10 * 60_000;
const HASH_BYTES = 32;

const checksummed = z.custom<Address>(
  (value) => typeof value === 'string' && isAddress(value) && getAddress(value) === value,
);
const hash = z.custom<Hex>(
  (value) =>
    typeof value === 'string' &&
    isHex(value, { strict: true }) &&
    size(value) === HASH_BYTES &&
    value === value.toLowerCase(),
);
/** An https origin and nothing else: a path, userinfo or query could carry a credential. */
const apiOrigin = z.custom<string>(
  (value) =>
    typeof value === 'string' &&
    URL.canParse(value) &&
    new URL(value).protocol === 'https:' &&
    new URL(value).origin === value,
);
const count = z.int().positive();
const beforeMaturity = z
  .int()
  .nonnegative()
  .max(24 * 60 * 60);
const blocks = z.int().nonnegative();
const wei = z.bigint().positive();

const settingsSchema = z.strictObject({
  /** Names this run in its intent ids, so a restart's acts never collide with an earlier run's. */
  runId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/),
  chainId: count,
  /** The rolling EOA's address, which pays the gas. */
  account: checksummed,
  midnight: checksummed,
  blue: checksummed,
  /** Each `BlueFallbackRolling` deployment, its runtime code's hash, and the block it appeared at. */
  deployments: z
    .array(
      z.strictObject({ address: checksummed, codeHash: hash, fromBlock: z.bigint().nonnegative() }),
    )
    .min(1),
  /** The Blue Markets a roll may land in. */
  blueMarkets: z.array(hash).min(1),
  /** The only borrowers whose configs and rolls the bot reads; absent reads every borrower's. */
  borrowers: z.array(checksummed).min(1).optional(),
  /** When rolling starts and when the warning and the page read, in seconds before maturity. */
  schedule: z
    .strictObject({
      leadSeconds: beforeMaturity,
      warnSeconds: beforeMaturity,
      pageSeconds: beforeMaturity,
    })
    .refine(
      ({ leadSeconds, warnSeconds, pageSeconds }) =>
        pageSeconds < leadSeconds && leadSeconds < warnSeconds,
    ),
  /** The smallest debt rolled in each configured Blue Market's loan token, in its smallest unit. */
  minDebts: z
    .array(
      z.strictObject({ loanToken: checksummed, assets: z.bigint().nonnegative().max(maxUint128) }),
    )
    .min(1)
    .refine(
      (minDebts) => new Set(minDebts.map(({ loanToken }) => loanToken)).size === minDebts.length,
    ),
  morphoApiOrigin: apiOrigin,
  kernel: z.strictObject({
    maxFeePerGasWei: wei,
    maxPriorityFeePerGasWei: z.bigint().nonnegative().optional(),
    maxSpendWei: wei,
    maxGasLimit: wei,
    finality: z.union([
      z.literal('safe'),
      z.literal('finalized'),
      z.strictObject({ depth: count }),
    ]),
    enrollment: z.enum(['enrolling', 'enrolled']),
  }),
  /** How often the sources and reports run, and how long a read authorizes what rests on it. */
  timing: z.strictObject({
    configsEveryMs: count,
    configsValidMs: count,
    positionsValidMs: count,
    reportsEveryMs: count,
  }),
  listingMaxAgeMs: count,
  /** How many native reservations the task family may hold; none stops it acting. */
  maxReservations: z.int().nonnegative(),
  /** Spaces a position's failed preparations and reverted rolls. */
  backoff: z.strictObject({ baseBlocks: blocks, maxBlocks: blocks }),
});

/**
 * Everything the roller builds its graph and kernel from: plain data, recorded in its journal's
 * header, so a replay builds the graph the run did. Never a key or a credential.
 */
export type RollerSettings = z.infer<typeof settingsSchema>;

const fieldsOf = (error: z.ZodError) =>
  error.issues.flatMap((issue) => {
    const path = issue.path.join('.');
    return issue.code === 'unrecognized_keys'
      ? issue.keys.map((key) => (path ? `${path}.${key}` : key))
      : [path || '(root)'];
  });

/** @throws InvalidSettingsError - naming each missing, malformed or unknown field. */
export const parseRollerSettings = (value: unknown): RollerSettings => {
  const parsed = settingsSchema.safeParse(value);
  if (!parsed.success) throw new InvalidSettingsError(fieldsOf(parsed.error));
  return parsed.data;
};

/** The settings a live run records, from its checked config, its signing account and its run id. */
export const rollerSettings = (
  config: CheckedConfig,
  run: Readonly<{ account: Address; runId: string }>,
) => {
  const { maxFeePerGasWei, maxSpendWei, maxGasLimit, finality, enrollment } = config.kernel;
  const { maxPriorityFeePerGasWei } = config.kernel;
  return parseRollerSettings({
    runId: run.runId,
    chainId: config.chainId,
    account: run.account,
    midnight: config.midnight,
    blue: config.blue,
    deployments: config.deployments,
    blueMarkets: config.blueMarkets,
    ...(config.borrowers && { borrowers: config.borrowers }),
    schedule: config.schedule,
    minDebts: config.minDebts,
    morphoApiOrigin: URL.canParse(config.morphoApiUrl)
      ? new URL(config.morphoApiUrl).origin
      : config.morphoApiUrl,
    kernel: {
      maxFeePerGasWei,
      ...(maxPriorityFeePerGasWei !== undefined && { maxPriorityFeePerGasWei }),
      maxSpendWei,
      maxGasLimit,
      finality,
      enrollment,
    },
    timing: TIMING,
    listingMaxAgeMs: LISTING_MAX_AGE_MS,
    maxReservations: TRANSACTION_KERNEL_RESERVATIONS,
    backoff: config.backoff,
  });
};
