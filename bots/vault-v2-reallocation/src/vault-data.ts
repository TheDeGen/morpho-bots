import type { InputMarketParams } from '@morpho-org/blue-sdk';
import type { LensRegistryClient } from '@morpho-org/viem-dlc/solidity';
import type { Address, Hex } from 'viem';

import { getChainAddresses } from '@morpho-org/blue-sdk';
import {
  adaptiveCurveIrmAbi,
  blueAbi,
  morphoMarketV1AdapterFactoryAbi,
  morphoMarketV1AdapterV2FactoryAbi,
  vaultV2FactoryAbi,
} from '@morpho-org/blue-sdk-viem';
import { mapLensResults } from '@morpho-org/viem-dlc/actions';
import { contract, struct, view } from '@morpho-org/viem-dlc/solidity';
import { advanceRateAtTarget, tryCatch } from '@repo/utils';
import { getAddress, isAddressEqual, zeroAddress } from 'viem';

import { InvalidVaultError } from './errors';

const BALANCES_MATH = '@repo/contracts/solidity/morpho/BalancesMath.sol';
const MathLib = contract(BALANCES_MATH, 'MathLib');
const SharesMathLib = contract(BALANCES_MATH, 'SharesMathLib');
const SafeCastLib = contract(BALANCES_MATH, 'SafeCastLib');
const IMorpho = contract('@repo/contracts/solidity/interfaces/IMorpho.sol');

const IIrm = contract('@repo/contracts/solidity/morpho/IIrm.sol');
const IVaultV2 = contract('@repo/contracts/solidity/vault-v2/IVaultV2.sol');
const IMorphoMarketV1Adapter = contract(
  '@repo/contracts/solidity/vault-v2/IMorphoMarketV1Adapter.sol',
);
const IMorphoMarketV1AdapterV2 = contract(
  '@repo/contracts/solidity/vault-v2/IMorphoMarketV1AdapterV2.sol',
);
const IERC20 = contract('@repo/contracts/solidity/vault-v2/IERC20.sol');
const AdapterKind = contract('./solidity/AdapterKind.sol');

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

/** One vault, plus the EOA whose allocator bit rides the same read as the market snapshot. */
const Input = struct('Input { address vault; address eoa; }');
/** One cap id's state, exactly the triple the vault enforces (de)allocations against. */
const CapsOut = struct(`CapsOut {
    uint256 absoluteCap;
    uint256 relativeCap;
    uint256 allocation;
  }`);
const AdapterOut = struct('AdapterOut { address adapter; uint8 kind; }');
const MarketOut = struct(`MarketOut {
    bytes32 id;
    bytes32 capId;
    MarketParams params;
    uint256 totalSupplyAssets;
    uint256 totalSupplyShares;
    uint256 totalBorrowAssets;
    CapsOut cap;
    CapsOut collateralCap;
    uint256 vaultAssets;
    uint256 rateAtTargetStored;
    uint256 utilizationBefore;
    uint256 elapsed;
    uint256 vaultShares;
  }`);
const VaultOut = struct(`VaultOut {
    bool isVaultV2;
    bool isAllocator;
    uint256 totalAssets;
    uint256 idleAssets;
    AdapterOut[] adapters;
    CapsOut adapterCap;
    MarketOut[] markets;
  }`);
const Projection = struct('Projection { MarketParams params; Market market; uint256 elapsed; }');
const CapKey = struct('CapKey { address vault; bytes32 id; }');
const AdapterKey = struct('AdapterKey { address vault; address adapter; }');
const MarketKey = struct(`MarketKey {
    address vault;
    address adapter;
    bytes32 id;
    MarketParams params;
    uint256 shares;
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

const readCaps = view('readCaps(CapKey key) returns (CapsOut caps)').using({ CapKey, CapsOut })`
    ${IVaultV2} vault = ${IVaultV2}(key.vault);
    caps.absoluteCap = vault.absoluteCap(key.id);
    caps.relativeCap = vault.relativeCap(key.id);
    caps.allocation = vault.allocation(key.id);
  `;

const readAdapterKind = view('readAdapterKind(address adapter) returns (uint8 kind)').using({
  marketV1AdapterFactory: morphoMarketV1AdapterFactoryAbi,
  marketV1AdapterV2Factory: morphoMarketV1AdapterV2FactoryAbi,
})`
    if (
        address(marketV1AdapterFactory) != address(0) &&
        marketV1AdapterFactory.isMorphoMarketV1Adapter(adapter)
    ) return ${AdapterKind}.MARKET_V1;
    if (
        address(marketV1AdapterV2Factory) != address(0) &&
        marketV1AdapterV2Factory.isMorphoMarketV1AdapterV2(adapter)
    ) return ${AdapterKind}.MARKET_V1_V2;
    return ${AdapterKind}.UNKNOWN;
  `;

// Reads the IRM's stored rateAtTarget BEFORE projecting: only Blue calling borrowRate advances it,
// and the fetcher finishes the advance with advanceRateAtTarget.
const readMarket = view('readMarket(MarketKey key) returns (MarketOut o)').using({
  MarketParams,
  Market,
  CapsOut,
  MarketOut,
  Projection,
  CapKey,
  MarketKey,
  morpho: blueAbi,
  adaptiveCurveIrm: adaptiveCurveIrmAbi,
  projectMarket,
  readCaps,
})`
    Market memory m;
    (
        m.totalSupplyAssets,
        m.totalSupplyShares,
        m.totalBorrowAssets,
        m.totalBorrowShares,
        m.lastUpdate,
        m.fee
    ) = morpho.market(key.id);
    o.id = key.id;
    o.params = key.params;
    o.elapsed = block.timestamp - m.lastUpdate;
    if (m.totalSupplyAssets != 0) {
        o.utilizationBefore = ${MathLib}.wDivDown(m.totalBorrowAssets, m.totalSupplyAssets);
    }
    if (key.params.irm == address(adaptiveCurveIrm)) {
        int256 signedRate = adaptiveCurveIrm.rateAtTarget(key.id);
        if (signedRate > 0) o.rateAtTargetStored = uint256(signedRate);
    }
    m = projectMarket(Projection({ params: key.params, market: m, elapsed: o.elapsed }));
    o.totalSupplyAssets = m.totalSupplyAssets;
    o.totalSupplyShares = m.totalSupplyShares;
    o.totalBorrowAssets = m.totalBorrowAssets;
    o.vaultShares = key.shares;
    o.vaultAssets = ${SharesMathLib}.toAssetsDown(
        key.shares,
        m.totalSupplyAssets,
        m.totalSupplyShares
    );
    o.capId = keccak256(abi.encode("this/marketParams", key.adapter, key.params));
    o.cap = readCaps(CapKey({ vault: key.vault, id: o.capId }));
    bytes32 collateralCapId = keccak256(abi.encode("collateralToken", key.params.collateralToken));
    o.collateralCap = readCaps(CapKey({ vault: key.vault, id: collateralCapId }));
  `;

// Fails closed for the legacy adapter alone: Blue credits the fee recipient's position with fee
// shares this projection only adds to the total. MorphoMarketV1AdapterV2 keeps its own supplyShares.
const readV1AdapterMarkets = view(
  'readV1AdapterMarkets(AdapterKey key) returns (MarketOut[] markets)',
).using({
  MarketParams,
  CapsOut,
  MarketOut,
  AdapterKey,
  MarketKey,
  morpho: blueAbi,
  readMarket,
})`
    require(key.adapter != morpho.feeRecipient(), "adapter is fee recipient");
    ${IMorphoMarketV1Adapter} adapter = ${IMorphoMarketV1Adapter}(key.adapter);
    markets = new MarketOut[](adapter.marketParamsListLength());
    for (uint256 i = 0; i < markets.length; i++) {
        MarketParams memory params = adapter.marketParamsList(i);
        bytes32 id = keccak256(abi.encode(params));
        (uint256 shares, , ) = morpho.position(id, key.adapter);
        markets[i] = readMarket(MarketKey({
            vault: key.vault,
            adapter: key.adapter,
            id: id,
            params: params,
            shares: shares
        }));
    }
  `;

const readV2AdapterMarkets = view(
  'readV2AdapterMarkets(AdapterKey key) returns (MarketOut[] markets)',
).using({
  MarketParams,
  CapsOut,
  MarketOut,
  AdapterKey,
  MarketKey,
  morpho: blueAbi,
  readMarket,
})`
    ${IMorphoMarketV1AdapterV2} adapter = ${IMorphoMarketV1AdapterV2}(key.adapter);
    markets = new MarketOut[](adapter.marketIdsLength());
    for (uint256 i = 0; i < markets.length; i++) {
        bytes32 id = adapter.marketIds(i);
        MarketParams memory params;
        (
            params.loanToken,
            params.collateralToken,
            params.oracle,
            params.irm,
            params.lltv
        ) = morpho.idToMarketParams(id);
        markets[i] = readMarket(MarketKey({
            vault: key.vault,
            adapter: key.adapter,
            id: id,
            params: params,
            shares: adapter.supplyShares(id)
        }));
    }
  `;

/**
 * One VaultV2's reallocation input at the pinned block: factory identity, the EOA's Allocator bit,
 * idle balance, adapter set, and, for the one shape the bot supports (a single factory-verified
 * Morpho Blue Market adapter), each Market's projected Blue state, the adapter's position, the IRM's
 * stored `rateAtTarget`, and all three cap levels.
 *
 * A non-VaultV2 address is data, not a failure: it comes back as `isVaultV2: false` with every other
 * field zeroed, since nothing else about it is safe to call. A revert skips the vault, and
 * {@link fetchVaults} throws on any skip.
 */
export const readVaultV2Snapshots = view(
  'readVaultV2Snapshots(Input input) returns (VaultOut o)',
).using({
  MarketParams,
  Input,
  CapsOut,
  AdapterOut,
  MarketOut,
  VaultOut,
  CapKey,
  AdapterKey,
  vaultV2Factory: vaultV2FactoryAbi,
  readAdapterKind,
  readCaps,
  readV1AdapterMarkets,
  readV2AdapterMarkets,
})`
    o.isVaultV2 = vaultV2Factory.isVaultV2(input.vault);
    if (!o.isVaultV2) return o;
    ${IVaultV2} vault = ${IVaultV2}(input.vault);
    o.isAllocator = vault.isAllocator(input.eoa);
    o.idleAssets = ${IERC20}(vault.asset()).balanceOf(input.vault);
    o.adapters = new AdapterOut[](vault.adaptersLength());
    uint256 qualifying = 0;
    uint256 marketAdapterIndex = 0;
    for (uint256 i = 0; i < o.adapters.length; i++) {
        address adapter = vault.adapters(i);
        uint8 kind = readAdapterKind(adapter);
        o.adapters[i] = AdapterOut({ adapter: adapter, kind: kind });
        if (kind != ${AdapterKind}.UNKNOWN) {
            qualifying++;
            marketAdapterIndex = i;
        }
    }
    if (o.adapters.length == 1 && qualifying == 1) {
        AdapterOut memory qualified = o.adapters[marketAdapterIndex];
        AdapterKey memory key = AdapterKey({ vault: input.vault, adapter: qualified.adapter });
        o.markets = qualified.kind == ${AdapterKind}.MARKET_V1
            ? readV1AdapterMarkets(key)
            : readV2AdapterMarkets(key);
        bytes32 adapterCapId = keccak256(abi.encode("this", qualified.adapter));
        o.adapterCap = readCaps(CapKey({ vault: input.vault, id: adapterCapId }));
    }
    o.totalAssets = vault.totalAssets();
  `;

/** The decoded `VaultOut` of {@link readVaultV2Snapshots}. */
export type LensVaultOut = Awaited<ReturnType<typeof readVaultV2Snapshots>>['results'][number];

const KIND_UNKNOWN = 0;

/** The block a read is pinned to: by hash, so it can never answer from another fork, or by number. */
type ReadAt = Readonly<{ blockHash: Hex }> | Readonly<{ blockNumber: bigint }>;

export type MarketState = {
  totalSupplyAssets: bigint;
  totalBorrowAssets: bigint;
};

/**
 * One cap id's state: the vault's absolute cap, WAD-scaled relative cap (fraction of totalAssets),
 * and the onchain `allocation(id)` the contract enforces both caps against.
 */
export type CapState = {
  absolute: bigint;
  relative: bigint;
  allocation: bigint;
};

export type VaultV2MarketData = {
  /** The Blue Market id (what strategy-config overrides key on). */
  id: Hex;
  /** The vault cap id (`keccak256(abi.encode("this/marketParams", adapter, params))`). */
  capId: Hex;
  params: InputMarketParams;
  state: MarketState;
  cap: CapState;
  /** The adapter's accrued position in this market, in assets. */
  vaultAssets: bigint;
  /**
   * The adapter's supply shares and the market's accrued total supply shares, which with
   * `state.totalSupplyAssets` convert a leg to the allocation the adapter reports.
   */
  shares: Readonly<{ vault: bigint; total: bigint }>;
  /** AdaptiveCurveIRM `rateAtTarget` after accrual; 0 for markets not on that IRM. */
  rateAtTarget: bigint;
  /**
   * Whether this market runs the chain's canonical AdaptiveCurveIRM. Only then is `rateAtTarget`
   * meaningful, so only then may APY↔utilization inversion be applied — see
   * {@link isAdaptiveCurveMarket}.
   */
  isAdaptiveCurve: boolean;
  /** A zero-collateral Blue Market never borrows, so no rate strategy applies to it. */
  isIdle: boolean;
};

export type VaultV2Data = {
  vaultAddress: Address;
  adapterAddress: Address;
  /**
   * Strict `isAllocator(eoa)` on the vault, read in the same call as the snapshot — deliberately
   * narrower than the V1 bot's allocator|curator|owner check, because VaultV2.allocate admits no
   * curator/owner fallback.
   */
  isAllocator: boolean;
  /** The vault's total assets, accrued onchain to the pinned block. */
  totalAssets: bigint;
  /** The vault's un-allocated asset balance (deallocate parks here; allocate draws from here). */
  idleAssets: bigint;
  /** Adapter-level ("this") cap state — an aggregate ceiling over every allocation. */
  adapterCap: CapState;
  /** Collateral-level cap state per distinct collateral token (checksummed key). */
  collateralCaps: Record<Address, CapState>;
  marketsData: VaultV2MarketData[];
  /**
   * Ids of the markets excluded from `apy-range` for running a foreign IRM. Precomputed here rather
   * than per read — the mapping below already walks every market.
   */
  nonAdaptiveCurveMarketIds: Hex[];
};

/**
 * A market qualifies only if it runs the chain's canonical AdaptiveCurveIRM **and** reports a
 * non-zero `rateAtTarget`. The second half is belt-and-suspenders: `AdaptiveCurveIrmLib`'s inverse
 * returns WAD for every rate when `rateAtTarget` is 0, which would silently read as "far below
 * range" and drain the adapter's whole position out of the market on valid, simulation-passing
 * calldata.
 */
const isAdaptiveCurveMarket = (irm: Address, rateAtTarget: bigint, chainId: number): boolean =>
  rateAtTarget > 0n && isAddressEqual(irm, getChainAddresses(chainId).adaptiveCurveIrm);

const toCapState = (caps: {
  absoluteCap: bigint;
  relativeCap: bigint;
  allocation: bigint;
}): CapState => ({
  absolute: caps.absoluteCap,
  relative: caps.relativeCap,
  allocation: caps.allocation,
});

/**
 * Shapes one decoded lens row into {@link VaultV2Data}. Throws {@link InvalidVaultError} when the
 * row is not a factory-made VaultV2 with exactly one factory-verified Morpho Blue Market adapter
 * (either adapter-contract generation) — the signing policy authorizes the vault as a tx target and
 * pins its adapter, so any other shape must fail loud.
 */
export const toVaultV2Data = (vault: Address, row: LensVaultOut, chainId: number): VaultV2Data => {
  if (!row.isVaultV2) {
    throw new InvalidVaultError(`VAULT_WHITELIST entry ${vault} is not a factory-made VaultV2`);
  }
  const qualifying = row.adapters.filter(({ kind }) => kind !== KIND_UNKNOWN);
  if (row.adapters.length !== 1 || qualifying.length !== 1) {
    throw new InvalidVaultError(
      `vault ${vault} must have exactly one Morpho Blue Market adapter; found ` +
        `${row.adapters.length} adapter(s) of which ${qualifying.length} qualify`,
    );
  }
  const adapterAddress = getAddress(qualifying[0]!.adapter);

  const marketsData = row.markets.map((market): VaultV2MarketData => {
    const rateAtTarget = advanceRateAtTarget(market);
    return {
      id: market.id,
      capId: market.capId,
      params: market.params,
      state: {
        totalSupplyAssets: market.totalSupplyAssets,
        totalBorrowAssets: market.totalBorrowAssets,
      },
      cap: toCapState(market.cap),
      vaultAssets: market.vaultAssets,
      shares: { vault: market.vaultShares, total: market.totalSupplyShares },
      rateAtTarget,
      isAdaptiveCurve: isAdaptiveCurveMarket(market.params.irm, rateAtTarget, chainId),
      isIdle: isAddressEqual(market.params.collateralToken, zeroAddress),
    };
  });

  // Markets sharing a collateral share one cap id; the lens reports the triple per market, so the
  // duplicates collapse to identical values here.
  const collateralCaps = Object.fromEntries(
    row.markets.map((market) => [
      getAddress(market.params.collateralToken),
      toCapState(market.collateralCap),
    ]),
  );

  return {
    vaultAddress: vault,
    adapterAddress,
    isAllocator: row.isAllocator,
    totalAssets: row.totalAssets,
    idleAssets: row.idleAssets,
    adapterCap: toCapState(row.adapterCap),
    collateralCaps,
    marketsData,
    nonAdaptiveCurveMarketIds: marketsData
      .filter((marketData) => !marketData.isAdaptiveCurve && !marketData.isIdle)
      .map((marketData) => marketData.id),
  };
};

/**
 * Reads EVERY given VaultV2's full reallocation input — factory identity, the EOA's allocator bit, idle
 * balance, adapter set, and per-market Blue state, position, `rateAtTarget`, and all three cap
 * levels — in ONE lens read pinned to `at`, so the snapshot is coherent across vaults and markets
 * alike; viem-dlc may page it across several `eth_call`s. The lens projects each market's accrual
 * read-only inside that call; only the IRM's `rateAtTarget` is finished off here, by
 * {@link advanceRateAtTarget} from `@repo/utils`.
 *
 * Throws if the call fails or the lens skips any vault; a non-VaultV2 address or an unsupported
 * adapter shape is carried as that vault's {@link InvalidVaultError} (see {@link toVaultV2Data}).
 * The client carries this bot's lens registry.
 */
export const fetchVaults = async (
  client: LensRegistryClient,
  vaults: readonly Address[],
  { chainId, at, eoa }: { chainId: number; at: ReadAt; eoa: Address },
): Promise<Map<string, VaultV2Result>> => {
  const {
    blue: morpho,
    adaptiveCurveIrm,
    vaultV2Factory,
    morphoMarketV1AdapterFactory,
    morphoMarketV1AdapterV2Factory,
  } = getChainAddresses(chainId);
  if (!vaultV2Factory) throw new InvalidVaultError(`chain ${chainId} has no VaultV2 factory`);
  const inputs = vaults.map((vault) => ({ vault, eoa }));
  // Leave gas adaptive until it is calibrated from observed `fixed_gas`, `item_gas_avg`, and
  // `item_gas_stddev`: unseeded calls resize from page feedback, which costs rounds, not coverage.
  const page = await readVaultV2Snapshots(client, {
    args: inputs,
    contracts: {
      morpho,
      adaptiveCurveIrm,
      vaultV2Factory,
      marketV1AdapterFactory: morphoMarketV1AdapterFactory ?? zeroAddress,
      marketV1AdapterV2Factory: morphoMarketV1AdapterV2Factory ?? zeroAddress,
    },
    ...('blockHash' in at ? { blockHash: at.blockHash, requireCanonical: true } : at),
  });
  const rows = mapLensResults(inputs, page, { key: ({ vault }) => vault.toLowerCase() });

  // Converted PER ROW, inside its own try: `toVaultV2Data` rejects a non-VaultV2 address and an
  // unsupported adapter shape, and one such vault in the whitelist must not reject the batch for
  // every other vault. The error is carried rather than thrown so the read can attribute it.
  const out = new Map<string, VaultV2Result>();
  for (const vault of vaults) {
    const row = rows.get(vault.toLowerCase());
    if (!row) continue;
    const { data, error } = tryCatch(() => toVaultV2Data(vault, row, chainId));
    out.set(vault.toLowerCase(), error ? { error } : { data });
  }
  return out;
};

/** One vault's outcome: either its converted snapshot, or why this vault alone is unusable. */
export type VaultV2Result =
  | { data: VaultV2Data; error?: undefined }
  | { data?: undefined; error: Error };
