import type { Address, Hex } from 'viem';

import { getAddress, maxUint256, parseUnits, zeroAddress } from 'viem';

import type { CheckedConfig } from '../src/config';
import type { OptedIn, RollingConfig } from '../src/discovery/configs';
import type { LensOut } from '../src/positions';

import { loadConfig } from '../src/config';
import { configIdOf } from '../src/discovery/configs';

export const ROLLING = getAddress('0x7bfa8207b818cc0e23a7abdcbe56572fabca831f');
export const USDC = getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913');
const USDC_DECIMALS = 6;
export const CBBTC = getAddress('0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf');
export const MIDNIGHT_ID: Hex =
  '0x6cb9f4a081803895ee5f8cb611c9a7ad7ccadd88d8a8343f478d9e5646efecac';
export const BLUE_ID: Hex = '0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836';
/** The Nov 27 2026 15:00 UTC maturity of {@link MIDNIGHT_ID}. */
export const MATURITY = 1_795_791_600n;
export const HOUR = 3_600n;
/** A one-hour schedule: roll from an hour before maturity, warn five hours before, page at it. */
export const SCHEDULE = { leadSeconds: 3_600, warnSeconds: 18_000, pageSeconds: 0 };

/** Base's environment for the deployment {@link ROLLING}, with placeholders for its secrets. */
export const BASE_ENV = {
  CHAIN_ID: '8453',
  RPC_URL: 'https://user:rpc-secret@base.example/v2/rpc-key',
  RPC_URL_FALLBACK: 'https://base-fallback.example/?key=fallback-secret',
  ROLLING_DEPLOYMENTS: `${ROLLING}:0x769d0a5a26ce108a5197f691f339bb0a84c2159da23ae0e1df626cfb56f2b847`,
  ROLLING_BLUE_MARKETS: BLUE_ID,
  ROLLING_LEAD_MINUTES: '60',
  ROLLING_WARN_MINUTES: '300',
  ROLLING_PAGE_MINUTES: '0',
  ROLLING_MIN_DEBT: '0',
  ROLLER_PRIVATE_KEY: `0x${'11'.repeat(32)}`,
  MORPHO_API_KEY: 'morpho-api-secret',
  HYPERNATIVE_CLIENT_ID: 'hypernative-client-id',
  HYPERNATIVE_CLIENT_SECRET: 'hypernative-client-secret',
  HYPERNATIVE_POLICY_ID: '00000000-0000-4000-8000-000000000001',
  INCIDENT_BLOCKLIST: '0x00000000000000000000000000000000000bad01',
  MAINNET_RPC_URL: 'https://mainnet.example/v2/mainnet-secret',
  MAX_FEE_GWEI: '1',
  MAX_SPEND_ETH: '0.001',
  MAX_GAS_LIMIT: '2000000',
  FINALITY_8453: 'safe',
  KERNEL_ENROLLMENT: 'enrolled',
  KERNEL_STATE_DIR: '/nonexistent',
  BUILD_REVISION: '0d58dd8e5',
  BUILD_IMAGE_TAG: 'test',
  JOURNAL_RUN_CAP_BYTES: '67108864',
};

/**
 * `env`'s config as `checkSetup` leaves it: each deployment located at Base's deployment block, and
 * the floor in USDC, the configured Blue Market's loan token.
 */
export const checkedConfig = (env: Record<string, string> = BASE_ENV): CheckedConfig => {
  const config = loadConfig(env);
  return {
    ...config,
    deployments: config.deployments.map((deployment) => ({
      ...deployment,
      fromBlock: 50_830_304n,
    })),
    minDebts: [{ loanToken: USDC, assets: parseUnits(config.minDebt, USDC_DECIMALS) }],
  };
};

/** A config open from six hours before maturity, with no incentive, rolling the whole debt only. */
export const rollingConfig = (overrides: Partial<RollingConfig> = {}): RollingConfig => ({
  midnightId: MIDNIGHT_ID,
  blueId: BLUE_ID,
  start: MATURITY - 6n * HOUR,
  end: MATURITY,
  incentiveAtStart: 0n,
  incentiveAtEnd: 0n,
  minRollableAssets: maxUint256,
  ...overrides,
});

export const optedIn = (
  user: Address,
  config: RollingConfig = rollingConfig(),
  deployment: Address = ROLLING,
): OptedIn => ({ deployment, user, configId: configIdOf(config), config });

/** A Midnight Market lending USDC against `collaterals`, maturing at `maturity`. */
export const midnightMarket = (
  maturity: bigint,
  collaterals: readonly Address[] = [CBBTC],
  overrides: Partial<LensOut['market']> = {},
): LensOut['market'] => ({
  chainId: 8453n,
  midnight: zeroAddress,
  loanToken: USDC,
  collateralParams: collaterals.map((token) => ({
    token,
    lltv: 1n,
    liquidationCursor: 0n,
    oracle: zeroAddress,
  })),
  maturity,
  rcfThreshold: 1n,
  enterGate: zeroAddress,
  liquidatorGate: zeroAddress,
  ...overrides,
});

/**
 * A valid, enabled, unlocked reading of `config` with one activated collateral matching a USDC/cbBTC
 * Blue Market; every field a test decides on is in `fields`.
 */
export const lensOut = (
  config: RollingConfig,
  fields: Pick<LensOut, 'debt' | 'blockTimestamp'> & Partial<LensOut>,
): LensOut => ({
  valid: true,
  isConfig: true,
  locked: false,
  midnightAuthorized: true,
  blueAuthorized: true,
  configId: configIdOf(config),
  collateralBitmap: 1n,
  collateral: 1n,
  blueLiquidity: 10n ** 15n,
  market: midnightMarket(MATURITY),
  blueMarketParams: {
    loanToken: USDC,
    collateralToken: CBBTC,
    oracle: zeroAddress,
    irm: zeroAddress,
    lltv: 1n,
  },
  ...fields,
});
