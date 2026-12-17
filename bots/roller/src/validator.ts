import type { Log, TxPayload, Validator, ValidatorReading } from '@repo/kernel';
import type { Address, Hex } from 'viem';

import { MarketUtils as BlueMarketUtils } from '@morpho-org/blue-sdk';
import { MarketUtils as MidnightMarketUtils } from '@morpho-org/midnight-sdk';
import { BlueFallbackRollingAbi } from '@repo/contracts';
import {
  decodeEventLog,
  decodeFunctionData,
  encodeFunctionData,
  getAbiItem,
  isAddress,
  isAddressEqual,
  isHex,
  maxUint128,
  size,
  toFunctionSelector,
} from 'viem';

import { InvalidValidatorConfigError } from './errors';

export type RollerValidatorConfig = Readonly<{
  deployments: readonly Address[];
  /** Blue Market ids (`MarketParamsLib.id`) a roll may land in. */
  blueMarkets: readonly Hex[];
  midnight: Address;
}>;

const NOTHING: ValidatorReading = {
  ok: true,
  creates: [],
  exposes: [],
  carries: [],
  retires: [],
  consumes: {},
};

const refuse = (reason: string): ValidatorReading => ({ ok: false, reason });

const ROLL = getAbiItem({ abi: BlueFallbackRollingAbi, name: 'roll' });
const ROLL_SELECTOR = toFunctionSelector(ROLL);
const ROLL_EVENT = getAbiItem({ abi: BlueFallbackRollingAbi, name: 'Roll' });
const ID_BYTES = 32;

/** The `roll` arguments `data` encodes exactly, or why it does not. */
const decodeRoll = (data: Hex) => {
  if (data.slice(0, 10).toLowerCase() !== ROLL_SELECTOR) return 'not roll';
  const { args } = decodeFunctionData({ abi: [ROLL], data });
  if (encodeFunctionData({ abi: [ROLL], args }).toLowerCase() !== data.toLowerCase())
    return 'calldata is not canonical';
  const [midnightMarket, blueMarketParams, user, , , , , , assets] = args;
  return { midnightMarket, blueMarketParams, user, assets };
};

const rolledBy = (log: Log, user: Address, midnightId: Hex) => {
  try {
    const { args } = decodeEventLog({
      abi: [ROLL_EVENT],
      topics: log.topics as [Hex, ...Hex[]],
      data: log.data as Hex,
    });
    return (
      isAddressEqual(args.user, user) && args.midnightId.toLowerCase() === midnightId.toLowerCase()
    );
  } catch {
    return false;
  }
};

const checkConfig = (config: RollerValidatorConfig) => {
  if (config.deployments.length === 0)
    throw new InvalidValidatorConfigError('no deployment is configured');
  if (!config.deployments.every((deployment) => isAddress(deployment)))
    throw new InvalidValidatorConfigError('a deployment is not an address');
  if (config.blueMarkets.length === 0)
    throw new InvalidValidatorConfigError('no Blue Market is configured');
  if (!config.blueMarkets.every((id) => isHex(id, { strict: true }) && size(id) === ID_BYTES))
    throw new InvalidValidatorConfigError('a Blue Market is not a 32-byte id');
  if (!isAddress(config.midnight))
    throw new InvalidValidatorConfigError('Midnight is not an address');
};

/**
 * Reads a `roll` to a configured deployment as creating no commitment: the deployment pays the debt
 * from the borrower's new Blue loan, so the account risks only the fee. `confirm` requires the
 * deployment's `Roll` log for the rolled position.
 */
export const rollerValidator = (config: RollerValidatorConfig): Validator => {
  checkConfig(config);
  const blueMarkets = new Set(config.blueMarkets.map((id) => id.toLowerCase()));
  const configured = (to: string) =>
    isAddress(to) && config.deployments.some((deployment) => isAddressEqual(deployment, to));

  const readRoll = (data: Hex, chainId: number): ValidatorReading => {
    const roll = decodeRoll(data);
    if (typeof roll === 'string') return refuse(roll);
    const { midnightMarket, blueMarketParams, assets } = roll;
    if (!blueMarkets.has(BlueMarketUtils.getMarketId(blueMarketParams).toLowerCase()))
      return refuse('the Blue Market is not configured');
    if (midnightMarket.chainId !== BigInt(chainId))
      return refuse('the Midnight Market is on another chain');
    if (!isAddressEqual(midnightMarket.midnight, config.midnight))
      return refuse('the Midnight Market is on another Midnight');
    if (!isAddressEqual(midnightMarket.loanToken, blueMarketParams.loanToken))
      return refuse('the markets lend different tokens');
    if (assets === 0n) return refuse('a roll moves no assets');
    if (assets > maxUint128) return refuse('assets exceed uint128');
    return NOTHING;
  };

  const confirm = (payload: TxPayload, logs: readonly Log[]) => {
    try {
      const roll = decodeRoll(payload.data as Hex);
      if (typeof roll === 'string' || !isAddress(payload.to)) return false;
      const to = payload.to;
      const midnightId = MidnightMarketUtils.toId(roll.midnightMarket);
      return logs.some(
        (log) =>
          isAddress(log.address) &&
          isAddressEqual(log.address, to) &&
          rolledBy(log, roll.user, midnightId),
      );
    } catch {
      return false;
    }
  };

  return {
    id: 'roller',
    version: 1,
    claims: (payload) => payload.kind === 'tx' && configured(payload.to),
    read: (payload, _witness, context) => {
      if (payload.kind !== 'tx') return refuse('only transactions are read');
      if (!configured(payload.to)) return refuse('not a configured deployment');
      if (payload.value !== 0n) return refuse('a roll carries no value');
      try {
        return readRoll(payload.data as Hex, context.chainId);
      } catch {
        return refuse('calldata does not decode');
      }
    },
    confirm,
  };
};
