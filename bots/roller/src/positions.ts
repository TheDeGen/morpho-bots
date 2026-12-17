import type { LensRegistryClient } from '@morpho-org/viem-dlc/solidity';
import type { Address, Hex } from 'viem';

import { mapLensResults } from '@morpho-org/viem-dlc/actions';
import { contract, struct, view } from '@morpho-org/viem-dlc/solidity';

import type { RollingConfig } from './discovery/configs';

import { configIdOf, configKey } from './discovery/configs';

const IBlueFallbackRolling = contract(
  '@repo/contracts/solidity/interfaces/IBlueFallbackRolling.sol',
);
const IMidnight = contract('@repo/contracts/solidity/interfaces/IMidnight.sol');
const IMorpho = contract('@repo/contracts/solidity/interfaces/IMorpho.sol');
const IMorphoStaticTyping = contract('@repo/contracts/solidity/morpho/IMorphoStaticTyping.sol');

const CollateralParams = struct(`CollateralParams {
    address token;
    uint256 lltv;
    uint256 liquidationCursor;
    address oracle;
  }`).from(IMidnight);
const Market = struct(`Market {
    uint256 chainId;
    address midnight;
    address loanToken;
    CollateralParams[] collateralParams;
    uint256 maturity;
    uint256 rcfThreshold;
    address enterGate;
    address liquidatorGate;
  }`).from(IMidnight);
const MarketParams = struct(`MarketParams {
    address loanToken;
    address collateralToken;
    address oracle;
    address irm;
    uint256 lltv;
  }`).from(IMorpho);
const Config = struct(`Config {
    bytes32 midnightId;
    bytes32 blueId;
    uint256 start;
    uint256 end;
    uint256 incentiveAtStart;
    uint256 incentiveAtEnd;
    uint256 minRollableAssets;
  }`);
const Input = struct('Input { address deployment; address user; Config config; }');
const LensOut = struct(`LensOut {
    bool valid;
    bool isConfig;
    bool locked;
    bool midnightAuthorized;
    bool blueAuthorized;
    uint64 blockTimestamp;
    bytes32 configId;
    uint128 debt;
    uint128 collateralBitmap;
    uint128 collateral;
    uint256 blueLiquidity;
    Market market;
    MarketParams blueMarketParams;
  }`);

const msb = view('msb(uint128 bitmap) returns (uint256 index)').using({})`
    while (bitmap >> (index + 1) != 0) {
        index++;
    }
  `;

/**
 * One opted-in config's position at the pinned block; `MIDNIGHT()` and `BLUE()` come from the
 * deployment itself. The outer call runs the read as a call to itself: a revert in it, for any reason
 * (a config naming a Midnight Market that does not exist, a target without code, returndata that does
 * not decode), is a `valid = false` row rather than a skip that fails the whole read. Running out of
 * gas re-reverts instead: EIP-150 leaves this frame 1/64 of the gas, so an answer here would be wrong,
 * not just missing.
 */
export const readRollerPositions = view(
  'readRollerPositions(Input input) returns (LensOut o)',
).using({
  CollateralParams,
  Market,
  MarketParams,
  Config,
  Input,
  LensOut,
  msb,
})`
    if (msg.sender != address(this)) {
        uint256 forwarded = gasleft();
        try this.readRollerPositions(input) returns (LensOut memory r) {
            return r;
        } catch {
            if (gasleft() < forwarded / 32) revert();
            return o;
        }
    }
    ${IBlueFallbackRolling} rolling = ${IBlueFallbackRolling}(input.deployment);
    ${IMidnight} midnight = ${IMidnight}(rolling.MIDNIGHT());
    address blue = rolling.BLUE();
    Config memory c = input.config;
    o.market = midnight.toMarket(c.midnightId);
    o.blueMarketParams = ${IMorpho}(blue).idToMarketParams(c.blueId);
    (uint128 supplied,, uint128 borrowed,,,) = ${IMorphoStaticTyping}(blue).market(c.blueId);
    o.blueLiquidity = supplied > borrowed ? supplied - borrowed : 0;
    o.configId = keccak256(
        abi.encode(c.midnightId, c.blueId, c.start, c.end, c.incentiveAtStart, c.incentiveAtEnd, c.minRollableAssets)
    );
    o.isConfig = rolling.isConfig(input.user, o.configId);
    o.locked = midnight.liquidationLocked(c.midnightId, input.user);
    o.midnightAuthorized = midnight.isAuthorized(input.user, input.deployment);
    o.blueAuthorized = ${IMorphoStaticTyping}(blue).isAuthorized(input.user, input.deployment);
    o.debt = midnight.debt(c.midnightId, input.user);
    o.collateralBitmap = midnight.collateralBitmap(c.midnightId, input.user);
    if (o.collateralBitmap != 0 && o.collateralBitmap & (o.collateralBitmap - 1) == 0) {
        o.collateral = midnight.collateral(c.midnightId, input.user, msb(o.collateralBitmap));
    }
    o.blockTimestamp = uint64(block.timestamp);
    o.valid = true;
  `;

/** One opted-in config to read: the lens reads `MIDNIGHT()` and `BLUE()` from `deployment` itself. */
type LensInput = Readonly<{ deployment: Address; user: Address; config: RollingConfig }>;

/**
 * One position as the lens read it, all at one block. `collateral` is the activated amount when
 * exactly one bit of `collateralBitmap` is set, else zero; `valid` is false for an input the lens
 * could not read.
 */
export type LensOut = Awaited<ReturnType<typeof readRollerPositions>>['results'][number];

/**
 * Reads every input in one lens call pinned to `blockHash`, which viem-dlc may page across several
 * `eth_call`s. Keyed by {@link configKey}; an element the lens skips fails the whole read. The
 * client carries this bot's lens registry.
 */
export const readPositions = async (
  client: LensRegistryClient,
  inputs: readonly LensInput[],
  blockHash: Hex,
): Promise<Map<string, LensOut>> => {
  const page = await readRollerPositions(client, {
    args: inputs,
    blockHash,
    requireCanonical: true,
  });
  return mapLensResults(inputs, page, {
    key: ({ deployment, user, config }) => configKey(deployment, user, configIdOf(config)),
  });
};
