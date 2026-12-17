import type { LensRegistryClient } from '@morpho-org/viem-dlc/solidity';
import type { Address, Hex } from 'viem';

import { AccrualPosition, Market, MAX_CONTINUOUS_FEE } from '@morpho-org/midnight-sdk';
import { mapLensResults } from '@morpho-org/viem-dlc/actions';
import { contract, struct, view } from '@morpho-org/viem-dlc/solidity';
import { isAddressEqual } from 'viem';

import type { WorldPosition } from '../../application/engine/world';

import { LadderAdapterError } from '../../errors';

const IMidnight = contract('@repo/contracts/solidity/interfaces/IMidnight.sol');

const CollateralParams = struct(`CollateralParams {
    address token;
    uint256 lltv;
    uint256 liquidationCursor;
    address oracle;
  }`).from(IMidnight);
const MidnightMarket = struct(`Market {
    uint256 chainId;
    address midnight;
    address loanToken;
    CollateralParams[] collateralParams;
    uint256 maturity;
    uint256 rcfThreshold;
    address enterGate;
    address liquidatorGate;
  }`).from(IMidnight);
const MarketState = struct(`MarketState {
    uint128 totalUnits;
    uint128 lossFactor;
    uint128 withdrawable;
    uint128 continuousFeeCredit;
    uint16 settlementFeeCbp0;
    uint16 settlementFeeCbp1;
    uint16 settlementFeeCbp2;
    uint16 settlementFeeCbp3;
    uint16 settlementFeeCbp4;
    uint16 settlementFeeCbp5;
    uint16 settlementFeeCbp6;
    uint32 continuousFee;
    uint8 tickSpacing;
  }`).from(IMidnight);
const PositionState = struct(`PositionState {
    uint128 credit;
    uint128 pendingFee;
    uint128 lastLossFactor;
    uint128 lastAccrual;
    uint128 debt;
    uint128 collateralBitmap;
  }`);
const Input = struct('Input { bytes32 id; address user; }');
const Output = struct(`Output {
    Market market;
    MarketState state;
    PositionState position;
    uint128[] collateral;
  }`);

// marketState returns 13 values, too many to destructure on the stack; its static tuple shares
// MarketState's ABI encoding, so it decodes into that struct whole.
const marketStateOf = view('marketStateOf(bytes32 id) returns (MarketState s)').using({
  MarketState,
  midnight: IMidnight,
})`
    (bool ok, bytes memory data) = address(midnight).staticcall(abi.encodeCall(${IMidnight}.marketState, (id)));
    require(ok, "marketState failed");
    s = abi.decode(data, (MarketState));
  `;

/**
 * One market's params and state, and `input.user`'s position and collateral in it. No try/catch:
 * an unknown market, or any read that fails, reverts and skips the item.
 */
export const readMarketPositions = view(
  'readMarketPositions(Input input) returns (Output o)',
).using({
  CollateralParams,
  Market: MidnightMarket,
  MarketState,
  PositionState,
  Input,
  Output,
  midnight: IMidnight,
  marketStateOf,
})`
    o.market = midnight.toMarket(input.id);
    o.state = marketStateOf(input.id);
    PositionState memory p = o.position;
    (p.credit, p.pendingFee, p.lastLossFactor, p.lastAccrual, p.debt, p.collateralBitmap) =
        midnight.position(input.id, input.user);
    o.collateral = new uint128[](o.market.collateralParams.length);
    for (uint256 i; i < o.collateral.length; ++i) {
        o.collateral[i] = midnight.collateral(input.id, input.user, i);
    }
  `;

/** One market's state and the user's position in it, as the lens reads them at one block. */
export type MarketLensOutput = Awaited<ReturnType<typeof readMarketPositions>>['results'][number];

/**
 * Reads every market's state and `user`'s position in it in one batched deployless `eth_call`,
 * pinned to `blockHash` (EIP-1898, `requireCanonical`).
 * @param client - A client over kit's deployless transport, carrying this bot's lens registry.
 * @param parameters - The Midnight singleton, the position owner, the markets, and the block hash.
 * @returns Each market's lens output by market ID. A market is absent when its item was skipped:
 * it reverted (an unknown market included) or the provider refused it.
 */
export const readMarketLens = async (
  client: LensRegistryClient,
  parameters: Readonly<{
    midnight: Address;
    user: Address;
    marketIds: readonly Hex[];
    blockHash: Hex;
  }>,
) => {
  const items = [...new Set(parameters.marketIds)].map((id) => ({ id, user: parameters.user }));
  const page = await readMarketPositions(client, {
    args: items,
    contracts: { midnight: parameters.midnight },
    blockHash: parameters.blockHash,
    requireCanonical: true,
  });
  return mapLensResults(items, page, { key: ({ id }) => id, onSkipped: 'omit' });
};

/**
 * The SDK market the lens read for `expected.marketId`, checked to be that market.
 * @param outputs - A {@link readMarketLens} result.
 * @param expected - The market ID it was read for, and the chain and Midnight singleton it must name.
 * @returns The market, its collateral params normalized by the SDK.
 * @throws `LadderAdapterError('position-unavailable')` for a declined element or one naming another
 * market, chain, or singleton; `LadderAdapterError('market-continuous-fee')` for a continuous fee
 * Midnight cannot hold, which every offer would otherwise sign as its fee cap; the SDK's own error
 * for params it rejects.
 */
export const lensMarket = (
  outputs: ReadonlyMap<Hex, MarketLensOutput>,
  expected: Readonly<{ marketId: Hex; chainId: number; midnight: Address }>,
) => {
  const output = outputs.get(expected.marketId);
  if (output === undefined) throw new LadderAdapterError('position-unavailable');
  const { state } = output;
  const market = new Market({
    params: output.market,
    totalUnits: state.totalUnits,
    lossFactor: state.lossFactor,
    withdrawable: state.withdrawable,
    continuousFeeCredit: state.continuousFeeCredit,
    settlementFeeCbps: [
      state.settlementFeeCbp0,
      state.settlementFeeCbp1,
      state.settlementFeeCbp2,
      state.settlementFeeCbp3,
      state.settlementFeeCbp4,
      state.settlementFeeCbp5,
      state.settlementFeeCbp6,
    ],
    continuousFee: state.continuousFee,
    tickSpacing: state.tickSpacing,
  });
  if (
    market.chainId !== BigInt(expected.chainId) ||
    !isAddressEqual(market.params.midnight, expected.midnight) ||
    market.id.toLowerCase() !== expected.marketId.toLowerCase()
  )
    throw new LadderAdapterError('position-unavailable');
  const { continuousFee } = market;
  if (!Number.isInteger(continuousFee) || continuousFee < 0 || continuousFee > MAX_CONTINUOUS_FEE)
    throw new LadderAdapterError('market-continuous-fee');
  return market;
};

/**
 * The maker's position the lens read for `expected.marketId`, accrued to `timestamp` by the SDK,
 * and its credit accrued again to `redeemBy`.
 * @param outputs - A {@link readMarketLens} result, read for `user`.
 * @param expected - What {@link lensMarket} checks, the position owner, the read block's
 * timestamp, and the latest timestamp a redemption decided on this read can land at.
 * @returns The world position with the market's params as the lens read them and its withdrawable
 * credit, its loan-token collateral present only when the market lists the loan token as collateral.
 * @throws What {@link lensMarket} throws, and the SDK's accrual error for a position state it
 * rejects.
 */
export const lensPosition = (
  outputs: ReadonlyMap<Hex, MarketLensOutput>,
  expected: Parameters<typeof lensMarket>[1] &
    Readonly<{ user: Address; timestamp: bigint; redeemBy: bigint }>,
): WorldPosition => {
  const output = outputs.get(expected.marketId);
  if (output === undefined) throw new LadderAdapterError('position-unavailable');
  const market = lensMarket(outputs, expected);
  const read = new AccrualPosition(
    { user: expected.user, ...output.position, collateral: output.collateral },
    market,
  );
  const position = read.accrueInterest(expected.timestamp);
  const { collateralParams, loanToken, maturity } = market.params;
  const loanIndex = collateralParams.findIndex((slot) => isAddressEqual(slot.token, loanToken));
  const loanSlot = collateralParams[loanIndex];
  const assets = loanSlot === undefined ? undefined : position.collateral[loanIndex];
  if (loanSlot !== undefined && assets === undefined)
    throw new LadderAdapterError('position-unavailable');
  return {
    marketId: expected.marketId,
    ...(loanSlot === undefined ? {} : { loanCollateral: { assets: assets!, lltv: loanSlot.lltv } }),
    credit: position.credit,
    debt: position.debt,
    lossFactor: market.lossFactor,
    maturity,
    tickSpacing: market.tickSpacing,
    continuousFee: market.continuousFee,
    params: output.market,
    withdrawable: market.withdrawable,
    redeemableCredit: read.accrueInterest(expected.redeemBy).credit,
  };
};
