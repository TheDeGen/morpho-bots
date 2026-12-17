import type { LensRegistryClient } from '@morpho-org/viem-dlc/solidity';
import type { Address, Hex } from 'viem';

import { mapLensResults } from '@morpho-org/viem-dlc/actions';
import { contract, struct, view } from '@morpho-org/viem-dlc/solidity';
import { lensKey } from '@repo/utils';

import type { MarketParams } from '../market';

import { marketId } from '../market';

const BALANCES_MATH = '@repo/contracts/solidity/morpho/BalancesMath.sol';
const MathLib = contract(BALANCES_MATH, 'MathLib');
const SharesMathLib = contract(BALANCES_MATH, 'SharesMathLib');
const IMorpho = contract('@repo/contracts/solidity/interfaces/IMorpho.sol');
const IIrm = contract('@repo/contracts/solidity/morpho/IIrm.sol');
const IOracle = contract('@repo/contracts/solidity/morpho/IOracle.sol');

const MarketParamsStruct = struct(
  'MarketParams { address loanToken; address collateralToken; address oracle; address irm; uint256 lltv; }',
).from(IMorpho);
const Market = struct(`Market {
    uint128 totalSupplyAssets;
    uint128 totalSupplyShares;
    uint128 totalBorrowAssets;
    uint128 totalBorrowShares;
    uint128 lastUpdate;
    uint128 fee;
  }`).from(IMorpho);
const Position = struct(
  'Position { uint256 supplyShares; uint128 borrowShares; uint128 collateral; }',
).from(IMorpho);

// One (marketParams, borrower) pair. The lens derives the id from params onchain, so a caller
// cannot smuggle in mismatched params: everything downstream keys off the committed id.
const Input = struct('Input { MarketParams params; address borrower; }');
const LensOut = struct(`LensOut {
    bool valid;
    bool hasDebt;
    bool healthy;
    uint64 blockTimestamp;
    uint128 borrowShares;
    uint128 collateral;
    uint256 accruedTotalBorrowAssets;
    uint256 totalBorrowShares;
    uint256 collateralPrice;
    uint256 lltv;
  }`);

/**
 * One position's liquidation reading at the pinned block: Blue's accrual
 * (MorphoBalancesLib.expectedMarketBalances) and `_isHealthy`. A forged param set derives an id
 * with no market and reverts. The envelope's call re-enters through `this` to run the body in a
 * child frame it can catch, so an input the lens cannot price is served as `valid: false` rather
 * than skipped, which reads the same as an element the provider refused.
 *
 * Running out of gas is not such an input. EIP-150 leaves this frame 1/64 of what it forwarded, so a
 * child that died of gas still reaches the catch: one that used nearly its whole allowance
 * re-reverts, and the element is skipped (loud) rather than served as invalid (silent).
 */
export const readBlueLiquidationPositions = view(
  'readBlueLiquidationPositions(Input input) returns (LensOut o)',
).using({
  MarketParams: MarketParamsStruct,
  Market,
  Position,
  Input,
  LensOut,
  morpho: IMorpho,
})`
    if (msg.sender != address(this)) {
        uint256 forwarded = gasleft();
        try this.readBlueLiquidationPositions(input) returns (LensOut memory r) {
            return r;
        } catch {
            if (gasleft() < forwarded / 32) revert();
            return o;
        }
    }
    bytes32 id = keccak256(abi.encode(input.params));
    Market memory m = morpho.market(id);
    require(m.lastUpdate != 0, "market not created");
    Position memory p = morpho.position(id, input.borrower);
    o.blockTimestamp = uint64(block.timestamp);
    o.valid = true;
    o.borrowShares = p.borrowShares;
    o.collateral = p.collateral;
    o.hasDebt = p.borrowShares > 0;
    o.totalBorrowShares = m.totalBorrowShares;
    o.lltv = input.params.lltv;
    uint256 tba = m.totalBorrowAssets;
    uint256 elapsed = block.timestamp - m.lastUpdate;
    if (elapsed != 0 && tba != 0 && input.params.irm != address(0)) {
        uint256 rate = ${IIrm}(input.params.irm).borrowRateView(input.params, m);
        tba += ${MathLib}.wMulDown(tba, ${MathLib}.wTaylorCompounded(rate, elapsed));
    }
    o.accruedTotalBorrowAssets = tba;
    uint256 price = ${IOracle}(input.params.oracle).price();
    o.collateralPrice = price;
    uint256 borrowed = ${SharesMathLib}.toAssetsUp(p.borrowShares, tba, m.totalBorrowShares);
    uint256 maxBorrow = ${MathLib}.wMulDown(${MathLib}.mulDivDown(p.collateral, price, 1e36), input.params.lltv);
    o.healthy = maxBorrow >= borrowed;
  `;

/** What the lens reads for one (marketParams, borrower) pair. The lens re-derives the id from
 * `params` onchain and reads state at it, so a mismatched param set is rejected (valid=false). */
export type LensInput = { params: MarketParams; borrower: Address };

/**
 * The per-pair reading, with the market's `params` echoed back from the input. When `valid` is true
 * the onchain id-commitment check passed, so these params are the ones the market at that id was
 * created with — safe to feed straight into `quote`, `plan`, and `liquidate`.
 */
export type LensOut = Awaited<
  ReturnType<typeof readBlueLiquidationPositions>
>['results'][number] & { params: MarketParams };

/**
 * Reads the liquidation lens for every pair in one lens read (no signer, no cache — decisions need
 * fresh state), pinned to `blockHash` and requiring it to stay canonical; viem-dlc may page it
 * across several `eth_call`s. Returns a map keyed by {@link lensKey} over `marketId(params)`, and
 * throws if the lens skips any pair. The client carries this bot's lens registry.
 */
export async function readBlueLiquidationLens(
  client: LensRegistryClient,
  morpho: Address,
  { pairs, blockHash }: { pairs: readonly LensInput[]; blockHash?: Hex },
): Promise<Map<string, LensOut>> {
  // Leave gas adaptive until it is calibrated from observed `fixed_gas`, `item_gas_avg`, and
  // `item_gas_stddev`: unseeded calls resize from page feedback, which costs rounds, not coverage.
  const page = await readBlueLiquidationPositions(client, {
    args: pairs,
    contracts: { morpho },
    ...(blockHash === undefined ? { blockTag: 'latest' } : { blockHash, requireCanonical: true }),
  });
  return mapLensResults(pairs, page, {
    key: ({ params, borrower }) => lensKey(marketId(params), borrower),
    value: (input, out): LensOut => ({ ...out, params: input.params }),
  });
}
