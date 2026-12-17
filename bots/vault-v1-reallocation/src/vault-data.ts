import type { InputMarketParams } from '@morpho-org/blue-sdk';
import type { LensRegistryClient } from '@morpho-org/viem-dlc/solidity';
import type { Address, Hex } from 'viem';

import { getChainAddresses } from '@morpho-org/blue-sdk';
import { adaptiveCurveIrmAbi, blueAbi } from '@morpho-org/blue-sdk-viem';
import { mapLensResults } from '@morpho-org/viem-dlc/actions';
import { contract, struct, view } from '@morpho-org/viem-dlc/solidity';
import { advanceRateAtTarget } from '@repo/utils';
import { isAddressEqual, zeroAddress } from 'viem';

const BALANCES_MATH = '@repo/contracts/solidity/morpho/BalancesMath.sol';
const MathLib = contract(BALANCES_MATH, 'MathLib');
const SharesMathLib = contract(BALANCES_MATH, 'SharesMathLib');
const SafeCastLib = contract(BALANCES_MATH, 'SafeCastLib');
const IMorpho = contract('@repo/contracts/solidity/interfaces/IMorpho.sol');
const IIrm = contract('@repo/contracts/solidity/morpho/IIrm.sol');
const IMetaMorpho = contract('@repo/contracts/solidity/metamorpho/IMetaMorpho.sol');

const MarketParams = struct(`MarketParams {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
  }`).from(IMorpho);
const Market = struct(`Market {
    uint128 totalSupplyAssets;
    uint128 totalSupplyShares;
    uint128 totalBorrowAssets;
    uint128 totalBorrowShares;
    uint128 lastUpdate;
    uint128 fee;
  }`).from(IMorpho);
/** One vault, plus the EOA whose allocator role rides the same read as the market snapshot. */
const Input = struct('Input { address vault; address eoa; }');
const Projection = struct('Projection { MarketParams params; Market market; uint256 elapsed; }');
const MarketOut = struct(`MarketOut {
    bytes32 id;
    MarketParams params;
    uint256 totalSupplyAssets;
    uint256 totalSupplyShares;
    uint256 totalBorrowAssets;
    uint256 cap;
    uint256 vaultAssets;
    uint256 rateAtTargetStored;
    uint256 utilizationBefore;
    uint256 elapsed;
  }`);
const VaultOut = struct(`VaultOut {
    address owner;
    address curator;
    bool isAllocator;
    MarketOut[] markets;
  }`);

// MorphoBalancesLib.expectedMarketBalances, read-only: no interest when no time passed, nothing is
// borrowed, or there is no IRM. lastUpdate stays put, so `elapsed` still reports the gap.
const projectMarket = view('projectMarket(Projection p) returns (Market m)').using({
  MarketParams,
  Market,
  Projection,
})`
    m = p.market;
    if (p.elapsed == 0 || m.totalBorrowAssets == 0 || p.params.irm == address(0)) return m;
    uint256 borrowRate = ${IIrm}(p.params.irm).borrowRateView(p.params, m);
    uint256 interest = ${MathLib}.wMulDown(m.totalBorrowAssets, ${MathLib}.wTaylorCompounded(borrowRate, p.elapsed));
    m.totalBorrowAssets += ${SafeCastLib}.toUint128(interest);
    m.totalSupplyAssets += ${SafeCastLib}.toUint128(interest);
    if (m.fee != 0) {
        uint256 feeAmount = ${MathLib}.wMulDown(interest, m.fee);
        uint256 feeShares = ${SharesMathLib}.toSharesDown(feeAmount, m.totalSupplyAssets - feeAmount, m.totalSupplyShares);
        m.totalSupplyShares += ${SafeCastLib}.toUint128(feeShares);
    }
  `;

/**
 * One vault's reallocation input at the pinned block: roles, then each withdraw-queue market's
 * projected Blue state, cap, the vault's assets, and the IRM's stored `rateAtTarget` (0 off the
 * canonical AdaptiveCurveIRM), which {@link advanceRateAtTarget} finishes offchain.
 *
 * A revert skips the vault, and {@link fetchVaults} throws on any skip. That includes a vault that
 * is Blue's fee recipient: Blue credits it the fee shares this projection only adds to the total, so
 * its assets would read low.
 */
export const readVaultV1Snapshots = view(
  'readVaultV1Snapshots(Input input) returns (VaultOut o)',
).using({
  MarketParams,
  Market,
  Input,
  Projection,
  MarketOut,
  VaultOut,
  morpho: blueAbi,
  adaptiveCurveIrm: adaptiveCurveIrmAbi,
  projectMarket,
})`
    require(input.vault != morpho.feeRecipient(), "vault is fee recipient");
    ${IMetaMorpho} vault = ${IMetaMorpho}(input.vault);
    o.owner = vault.owner();
    o.curator = vault.curator();
    o.isAllocator = vault.isAllocator(input.eoa);
    uint256 length = vault.withdrawQueueLength();
    o.markets = new MarketOut[](length);
    for (uint256 i = 0; i < length; i++) {
        bytes32 id = vault.withdrawQueue(i);
        MarketParams memory params;
        (params.loanToken, params.collateralToken, params.oracle, params.irm, params.lltv) =
            morpho.idToMarketParams(id);
        Market memory m;
        (
            m.totalSupplyAssets,
            m.totalSupplyShares,
            m.totalBorrowAssets,
            m.totalBorrowShares,
            m.lastUpdate,
            m.fee
        ) = morpho.market(id);
        (uint256 supplyShares,,) = morpho.position(id, input.vault);
        (uint184 cap,,) = vault.config(id);
        uint256 elapsed = block.timestamp - m.lastUpdate;
        uint256 utilizationBefore =
            m.totalSupplyAssets == 0 ? 0 : ${MathLib}.wDivDown(m.totalBorrowAssets, m.totalSupplyAssets);
        uint256 rateAtTargetStored = 0;
        if (params.irm == address(adaptiveCurveIrm)) {
            int256 signedRate = adaptiveCurveIrm.rateAtTarget(id);
            if (signedRate > 0) rateAtTargetStored = uint256(signedRate);
        }
        m = projectMarket(Projection({ params: params, market: m, elapsed: elapsed }));
        o.markets[i] = MarketOut({
            id: id,
            params: params,
            totalSupplyAssets: m.totalSupplyAssets,
            totalSupplyShares: m.totalSupplyShares,
            totalBorrowAssets: m.totalBorrowAssets,
            cap: cap,
            vaultAssets: ${SharesMathLib}.toAssetsDown(supplyShares, m.totalSupplyAssets, m.totalSupplyShares),
            rateAtTargetStored: rateAtTargetStored,
            utilizationBefore: utilizationBefore,
            elapsed: elapsed
        });
    }
  `;

/** The block a read is pinned to: by hash, so it can never answer from another fork, or by number. */
type ReadAt = Readonly<{ blockHash: Hex }> | Readonly<{ blockNumber: bigint }>;

export type MarketState = {
  totalSupplyAssets: bigint;
  totalBorrowAssets: bigint;
};

export type VaultMarketData = {
  id: Hex;
  params: InputMarketParams;
  state: MarketState;
  /** The vault's supply cap for this market (`config(id).cap`). */
  cap: bigint;
  /** The vault's current position in this market, in assets (shares converted down). */
  vaultAssets: bigint;
  /** AdaptiveCurveIRM `rateAtTarget` after accrual; 0 for markets not on that IRM. */
  rateAtTarget: bigint;
  /**
   * Whether this market runs the chain's canonical AdaptiveCurveIRM. Only then is `rateAtTarget`
   * meaningful, so only then may APY↔utilization inversion be applied — see
   * {@link isAdaptiveCurveMarket}.
   */
  isAdaptiveCurve: boolean;
  /**
   * The vault's idle market: the zero-collateral market Vault V1 uses to park unallocated assets.
   * It never borrows, so no rate strategy applies to it — it only ever absorbs or supplies a plan's
   * imbalance.
   */
  isIdle: boolean;
};

export type VaultData = {
  vaultAddress: Address;
  owner: Address;
  curator: Address;
  /**
   * `isAllocator(eoa)` on this vault, read in the same call as the snapshot. Combined with `owner`
   * and `curator` it is the whole of Vault V1's `onlyAllocatorRole`.
   */
  isAllocator: boolean;
  marketsData: VaultMarketData[];
  /**
   * Ids of the non-idle markets excluded from `apy-range` for running a foreign IRM. Precomputed
   * here rather than per read — the mapping above already walks every market.
   */
  nonAdaptiveCurveMarketIds: Hex[];
};

/**
 * A market qualifies only if it runs the chain's canonical AdaptiveCurveIRM **and** reports a
 * non-zero `rateAtTarget`. The second half is belt-and-suspenders: `AdaptiveCurveIrmLib`'s inverse
 * returns WAD for every rate when `rateAtTarget` is 0, which would silently read as "far below
 * range" and drain the vault's whole position out of the market on valid, simulation-passing
 * calldata.
 */
const isAdaptiveCurveMarket = (irm: Address, rateAtTarget: bigint, chainId: number): boolean =>
  rateAtTarget > 0n && isAddressEqual(irm, getChainAddresses(chainId).adaptiveCurveIrm);

/**
 * Reads EVERY given vault's full reallocation input — roles, withdraw queue, and per-market Blue
 * state, cap, position, and `rateAtTarget` — in ONE lens read pinned to `at`, so the snapshot is
 * coherent across vaults and markets alike; viem-dlc may page it across several `eth_call`s. The
 * lens projects each market's accrual read-only inside that call; only the IRM's `rateAtTarget` is
 * finished off here, by {@link advanceRateAtTarget} from `@repo/utils`.
 *
 * Keyed by lower-cased vault address. Throws if the call fails or the lens skips any vault, so a
 * returned map holds a row for every vault. The client carries this bot's lens registry.
 */
export const fetchVaults = async (
  client: LensRegistryClient,
  vaults: readonly Address[],
  { chainId, at, eoa }: { chainId: number; at: ReadAt; eoa: Address },
): Promise<Map<string, VaultData>> => {
  const { blue: morpho, adaptiveCurveIrm } = getChainAddresses(chainId);
  const vaultInputs = vaults.map((vault) => ({ vault, eoa }));
  // Leave gas adaptive until it is calibrated from observed `fixed_gas`, `item_gas_avg`, and
  // `item_gas_stddev`: unseeded calls resize from page feedback, which costs rounds, not coverage.
  const page = await readVaultV1Snapshots(client, {
    args: vaultInputs,
    contracts: { morpho, adaptiveCurveIrm },
    ...('blockHash' in at ? { blockHash: at.blockHash, requireCanonical: true } : at),
  });
  const rows = mapLensResults(vaultInputs, page, { key: ({ vault }) => vault.toLowerCase() });
  return new Map(
    vaults
      .map((vault) => [vault, rows.get(vault.toLowerCase())] as const)
      .filter((entry): entry is readonly [Address, NonNullable<(typeof entry)[1]>] => !!entry[1])
      .map(([vault, row]) => [vault.toLowerCase(), toVaultData(vault, row, chainId)]),
  );
};

const toVaultData = (
  vault: Address,
  row: Awaited<ReturnType<typeof readVaultV1Snapshots>>['results'][number],
  chainId: number,
): VaultData => {
  // The lens walks `withdrawQueue` in order, so array order is withdraw-queue order.
  const marketsData = row.markets.map((market): VaultMarketData => {
    const rateAtTarget = advanceRateAtTarget(market);
    return {
      id: market.id,
      params: market.params,
      state: {
        totalSupplyAssets: market.totalSupplyAssets,
        totalBorrowAssets: market.totalBorrowAssets,
      },
      cap: market.cap,
      vaultAssets: market.vaultAssets,
      rateAtTarget,
      isAdaptiveCurve: isAdaptiveCurveMarket(market.params.irm, rateAtTarget, chainId),
      isIdle: isAddressEqual(market.params.collateralToken, zeroAddress),
    };
  });

  return {
    vaultAddress: vault,
    owner: row.owner,
    curator: row.curator,
    isAllocator: row.isAllocator,
    marketsData,
    nonAdaptiveCurveMarketIds: marketsData
      .filter((marketData) => !marketData.isAdaptiveCurve && !marketData.isIdle)
      .map((marketData) => marketData.id),
  };
};
