import type { BotLogger } from '@repo/kit';
import type { Address, Chain, Client, Hex, LocalAccount } from 'viem';

import { BlueFallbackRollingAbi } from '@repo/contracts';
import {
  blocksFor,
  createHttpTransport,
  createMarketTip,
  feeCeiling,
  firstBid,
  gasLimitFor,
  stepCap,
  transactionKernelConfig,
  transactionKernelSpec,
} from '@repo/kit';
import { bigintMin } from '@repo/utils';
import { createPublicClient, getAbiItem, isAddressEqual, toFunctionSelector } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { estimateGas, getBlock } from 'viem/actions';
import { estimateL1Fee } from 'viem/op-stack';

import type { Config } from './config';
import type { PrepareDeps } from './prepare';
import type { RollerSettings } from './settings';

import { STUCK_MS } from './config';
import { MissingBaseFeeError, SettingsMismatchError } from './errors';
import { rollerValidator } from './validator';

/** A simulation and a fee estimate, with their retries. */
export const PREPARE_TIMEOUT_MS = 10_000;
export const KERNEL_EFFECT_TIMEOUT_MS = 10_000;
const MIN_EVIDENCE_AGE_BLOCKS = 64;
const ROLL_SELECTOR = toFunctionSelector(getAbiItem({ abi: BlueFallbackRollingAbi, name: 'roll' }));

/** Deliberately twice what one roll rests on: a positions read's validity plus its preparation. */
const maxEvidenceAgeBlocks = (settings: RollerSettings) =>
  blocksFor(
    2 * (settings.timing.positionsValidMs + PREPARE_TIMEOUT_MS),
    { id: settings.chainId },
    MIN_EVIDENCE_AGE_BLOCKS,
  );

/** The EOA that rolls and pays the gas. Only the kernel signs with it, through the signer's default-deny policy. */
export const rollerAccount = (config: Pick<Config, 'privateKey'>) =>
  privateKeyToAccount(config.privateKey);

const deploymentsOf = (settings: RollerSettings) =>
  settings.deployments.map(({ address }) => address);

const limitsOf = (settings: RollerSettings) => ({
  chainId: settings.chainId,
  targets: deploymentsOf(settings),
  maxSpendWei: settings.kernel.maxSpendWei,
  stuckMs: STUCK_MS,
  maxEvidenceAgeBlocks: maxEvidenceAgeBlocks(settings),
});

const validatorOf = (settings: RollerSettings) =>
  rollerValidator({
    deployments: deploymentsOf(settings),
    blueMarkets: settings.blueMarkets,
    midnight: settings.midnight,
  });

/** The kernel's configuration: `roll` on the configured deployments only. */
export const rollerKernelConfig = (settings: RollerSettings) =>
  transactionKernelConfig(
    limitsOf(settings),
    { id: settings.chainId },
    { account: settings.account, validator: validatorOf(settings) },
  );

/**
 * The live kernel's chain, ledger and effects for the roller's account, its signer bounded by the
 * same settings {@link rollerKernelConfig} builds from.
 * @throws SettingsMismatchError - when `account` or `config`'s chain is not the one `settings` record.
 */
export const rollerKernel = (
  settings: RollerSettings,
  options: Readonly<{ config: Config; account: LocalAccount; logger: BotLogger }>,
) => {
  const { config, account, logger } = options;
  if (config.chain.id !== settings.chainId) throw new SettingsMismatchError('chainId');
  if (!isAddressEqual(account.address, settings.account))
    throw new SettingsMismatchError('account');
  return transactionKernelSpec({
    settings: { ...settings.kernel, stateDirectory: config.kernel.stateDirectory },
    limits: { ...limitsOf(settings), selector: ROLL_SELECTOR },
    validator: validatorOf(settings),
    account,
    chain: config.chain,
    client: createPublicClient({
      chain: config.chain,
      transport: createHttpTransport(config.endpoints),
    }),
    endpoints: config.endpoints,
    effectTimeoutMs: KERNEL_EFFECT_TIMEOUT_MS,
    logger,
  });
};

/**
 * What sending one call costs on the chain now: its gas, the base fee, any L1 data fee, and the
 * market tip the kernel signer bids with, so the preflight quotes the bid the signer would sign.
 */
export type FeeReads = (call: Readonly<{ account: Address; to: Address; data: Hex }>) => Promise<
  Readonly<{
    estimatedGas: bigint;
    baseFeePerGas: bigint | null;
    l1Data: bigint;
    tip: bigint | undefined;
  }>
>;

/** {@link FeeReads} from `client`, with an L1 data fee only on a chain that charges one. */
export const chainFeeReads = (client: Client, chain: Chain): FeeReads => {
  const marketTip = createMarketTip(client, undefined);
  return async (call) => {
    const [estimatedGas, { baseFeePerGas }, l1Data, tip] = await Promise.all([
      estimateGas(client, call),
      getBlock(client, { blockTag: 'latest' }),
      chain.contracts?.gasPriceOracle ? estimateL1Fee(client, { ...call, chain }) : 0n,
      marketTip(),
    ]);
    return { estimatedGas, baseFeePerGas, l1Data, tip };
  };
};

/** {@link PrepareDeps.feesFor} for a `roll` from the settings' account, as the kernel signs it. */
export const rollFees =
  (settings: RollerSettings, reads: FeeReads): PrepareDeps['feesFor'] =>
  async (to, data) => {
    const { maxFeePerGasWei, maxGasLimit, maxSpendWei, maxPriorityFeePerGasWei } = settings.kernel;
    const { estimatedGas, baseFeePerGas, l1Data, tip } = await reads({
      account: settings.account,
      to,
      data,
    });
    if (baseFeePerGas === null) throw new MissingBaseFeeError(settings.chainId);
    const gasLimit = gasLimitFor(estimatedGas, maxGasLimit);
    const maxFeePerGas = stepCap(feeCeiling(maxFeePerGasWei, maxSpendWei));
    return {
      l1Data,
      baseFee: baseFeePerGas,
      gasLimit,
      firstBid: (fee) =>
        firstBid({
          fee: bigintMin(fee, maxSpendWei),
          estimatedGas,
          baseFee: baseFeePerGas,
          maxFeePerGas,
          gasLimit,
          tip,
          maxPriorityFeePerGasWei,
        }),
    };
  };
