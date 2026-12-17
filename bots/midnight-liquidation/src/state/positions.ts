import type { LensRegistryClient } from '@morpho-org/viem-dlc/solidity';
import type { Address, Hex } from 'viem';

import { mapLensResults } from '@morpho-org/viem-dlc/actions';
import { contract, struct, view } from '@morpho-org/viem-dlc/solidity';
import { lensKey } from '@repo/utils';

import type { Market } from '../execution/encode-call';

const IMidnight = contract('@repo/contracts/solidity/interfaces/IMidnight.sol');
const MathLib = contract('@repo/contracts/solidity/morpho/BalancesMath.sol', 'MathLib');
const IOracle = contract('@repo/contracts/solidity/morpho/IOracle.sol');
const ILiquidatorGate = contract('@repo/contracts/solidity/midnight/IGate.sol', 'ILiquidatorGate');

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
/** One (id, borrower) pair, and the Executor whose `canLiquidate` the gate is asked about. */
const Input = struct('Input { bytes32 id; address borrower; address caller; }');
const Holding = struct(`Holding {
    bytes32 id;
    address borrower;
    uint256 debt;
    uint128 bitmap;
    Market market;
  }`);
const Totals = struct('Totals { uint256 maxDebt; uint256 badDebt; }');
const CollateralSlot = struct(`CollateralSlot {
    uint8 index;
    uint128 amt;
    uint256 price;
    uint256 maxLif;
    uint256 lltv;
  }`);
const LensOut = struct(`LensOut {
    bool valid;
    bool hasDebt;
    bool healthy;
    bool locked;
    bool gateAllows;
    uint64 blockTimestamp;
    uint128 debt;
    uint128 maxDebt;
    uint128 badDebt;
    uint128 activatedBitmap;
    CollateralSlot[] collaterals;
    Market market;
  }`);

// Midnight's ConstantsLib.maxLif @ 336b924a, mulDivDown on both divisions.
const maxLif = view('maxLif(CollateralParams cp) returns (uint256)').using({ CollateralParams })`
    return ${MathLib}.mulDivDown(1e18, 1e18, 1e18 - ${MathLib}.mulDivDown(cp.liquidationCursor, 1e18 - cp.lltv, 1e18));
  `;

// liquidate()'s loop over the activated slots in descending market index: maxDebt rounds down
// twice, badDebt starts at the debt and rounds up twice, floored at 0 per slot.
const accumulate = view('accumulate(Holding h) returns (Totals t)').using({
  CollateralParams,
  Market: MidnightMarket,
  Holding,
  Totals,
  midnight: IMidnight,
  maxLif,
})`
    t.badDebt = h.debt;
    uint128 work = h.bitmap;
    while (work != 0) {
        uint256 idx;
        while (work >> (idx + 1) != 0) {
            idx++;
        }
        CollateralParams memory cp = h.market.collateralParams[idx];
        uint256 amt = midnight.collateral(h.id, h.borrower, idx);
        uint256 price = ${IOracle}(cp.oracle).price();
        t.maxDebt += ${MathLib}.mulDivDown(${MathLib}.mulDivDown(amt, price, 1e36), cp.lltv, 1e18);
        uint256 seizable = ${MathLib}.mulDivUp(${MathLib}.mulDivUp(amt, price, 1e36), 1e18, maxLif(cp));
        t.badDebt = t.badDebt > seizable ? t.badDebt - seizable : 0;
        work &= ~(uint128(1) << idx);
    }
  `;

// Every activated slot in descending market index, read in a second pass after accumulate, so a
// panic there is served as invalid before a slot read can run out of gas.
const collateralSlots = view('collateralSlots(Holding h) returns (CollateralSlot[] slots)').using({
  CollateralParams,
  Market: MidnightMarket,
  Holding,
  CollateralSlot,
  midnight: IMidnight,
  maxLif,
})`
    uint256 count;
    for (uint128 bits = h.bitmap; bits != 0; bits >>= 1) {
        count += bits & 1;
    }
    slots = new CollateralSlot[](count);
    uint128 work = h.bitmap;
    for (uint256 n = 0; work != 0; n++) {
        uint256 idx;
        while (work >> (idx + 1) != 0) {
            idx++;
        }
        CollateralParams memory cp = h.market.collateralParams[idx];
        slots[n] = CollateralSlot({
            index: uint8(idx),
            amt: midnight.collateral(h.id, h.borrower, idx),
            price: ${IOracle}(cp.oracle).price(),
            maxLif: maxLif(cp),
            lltv: cp.lltv
        });
        work &= ~(uint128(1) << idx);
    }
  `;

/**
 * One position's liquidation inputs at the pinned block. `market` is Midnight's own `toMarket(id)`,
 * so sizing and the eventual call don't trust an offchain struct; `maxDebt` and `badDebt` mirror
 * the `liquidate` loop (down-down, and ceil-ceil floored at 0 per slot).
 *
 * The envelope's call re-enters the lens through `this`. A position it cannot price (a revert or a
 * panic anywhere in the read) comes back as data, a zeroed row with `valid` false, rather than as a
 * skip that would fail every pair. A re-entry that ran out of gas leaves under 1/64 of the gas behind
 * (EIP-150), so the lens reverts instead and the pair is skipped, never served as unpriceable.
 */
export const readMidnightPositions = view(
  'readMidnightPositions(Input input) returns (LensOut o)',
).using({
  CollateralParams,
  Market: MidnightMarket,
  Input,
  Holding,
  Totals,
  CollateralSlot,
  LensOut,
  midnight: IMidnight,
  accumulate,
  collateralSlots,
})`
    if (msg.sender != address(this)) {
        uint256 forwarded = gasleft();
        try this.readMidnightPositions(input) returns (LensOut memory served) {
            return served;
        } catch {
            if (gasleft() < forwarded / 32) revert();
            return o;
        }
    }
    Market memory market = midnight.toMarket(input.id);
    o.blockTimestamp = uint64(block.timestamp);
    o.valid = true;
    o.market = market;
    uint256 debt = midnight.debt(input.id, input.borrower);
    o.debt = uint128(debt);
    o.hasDebt = debt > 0;
    o.locked = midnight.liquidationLocked(input.id, input.borrower);
    if (market.liquidatorGate == address(0)) {
        o.gateAllows = true;
    } else {
        try ${ILiquidatorGate}(market.liquidatorGate).canLiquidate(input.caller) returns (bool allows) {
            o.gateAllows = allows;
        } catch {}
    }
    o.activatedBitmap = midnight.collateralBitmap(input.id, input.borrower);
    Holding memory h = Holding({
        id: input.id,
        borrower: input.borrower,
        debt: debt,
        bitmap: o.activatedBitmap,
        market: market
    });
    Totals memory t = accumulate(h);
    o.maxDebt = uint128(t.maxDebt);
    o.badDebt = uint128(t.badDebt);
    o.healthy = t.maxDebt >= debt;
    o.collaterals = collateralSlots(h);
  `;

/** What the lens reads for one (id, borrower) pair. The lens fetches the Market onchain from
 * `id`; `caller` is the Executor (the liquidate `msg.sender`), whose `canLiquidate` is checked —
 * not the EOA. */
export type LensInput = { id: Hex; borrower: Address; caller: Address };

/**
 * One activated collateral slot as the lens read it, all at the same block. `index` is the
 * MARKET-level index into `market.collateralParams` — what `liquidate` takes — not this slot's
 * position in {@link LensOut.collaterals}.
 */
export type LensCollateral = {
  index: number;
  amt: bigint;
  price: bigint;
  maxLif: bigint;
  lltv: bigint;
};

/** Decoded `LensOut` (uint8 → number, uint64/128/256 → bigint, per viem). */
export type LensOut = {
  valid: boolean;
  hasDebt: boolean;
  healthy: boolean;
  locked: boolean;
  gateAllows: boolean;
  blockTimestamp: bigint;
  debt: bigint;
  maxDebt: bigint;
  badDebt: bigint;
  activatedBitmap: bigint;
  /**
   * Every activated slot, in descending market index — **not** ranked, and empty for a position whose
   * collateral has all been seized. Ranking is `planCandidates`' job.
   */
  collaterals: readonly LensCollateral[];
  /** Full Market read onchain via `toMarket(id)`; pass straight into `liquidate`. */
  market: Market;
};

/**
 * Reads the liquidation lens for every pair in one lens read (no cache — decisions need fresh
 * state), pinned to `blockHash` when given, which must stay canonical. Returns a map keyed by
 * {@link lensKey}, and throws if the call fails or the lens skips any pair. The client carries this
 * bot's lens registry.
 */
export async function fetchMidnightPositions(
  client: LensRegistryClient,
  midnight: Address,
  { pairs, blockHash }: { pairs: readonly LensInput[]; blockHash?: Hex },
): Promise<Map<string, LensOut>> {
  // No `batch.gas`: populate it from the wide event's `fixed_gas` / `item_gas_avg` /
  // `item_gas_stddev` once real traffic has been observed.
  const read = { args: pairs, contracts: { midnight } };
  const page = await readMidnightPositions(
    client,
    blockHash === undefined ? read : { ...read, blockHash, requireCanonical: true },
  );
  return mapLensResults(pairs, page, {
    key: ({ id, borrower }) => lensKey(id, borrower),
    value: (_input, out): LensOut => out,
  });
}
