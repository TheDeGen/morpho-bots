import type { Log, Payload, TxPayload } from '@repo/kernel';
import type { Address, ContractFunctionArgs, Hex } from 'viem';

import { BlueFallbackRollingAbi } from '@repo/contracts';
import {
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionData,
  getAbiItem,
  maxUint128,
  zeroAddress,
} from 'viem';
import { describe, expect, it } from 'vitest';

import { InvalidValidatorConfigError } from '../src/errors';
import { rollerValidator, type RollerValidatorConfig } from '../src/validator';
import { itReadsAsRecorded } from './recorded-readings';

const DEPLOYMENT: Address = '0x7bfA8207B818cc0e23a7aBdCBe56572fAbCa831F';
const MIDNIGHT: Address = '0xAdedD8ab6dE832766Fedf0FaC4992E5C4D3EA18A';
const USDC: Address = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const WETH: Address = '0x4200000000000000000000000000000000000006';
const CBBTC: Address = '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf';
const ORACLE: Address = '0x663BECd10daE6C4A3Dcd89F1d76c1174199639B9';
const IRM: Address = '0x46415998764C29aB2a25CbeA6254146D50D22687';
const USER: Address = '0x1111111111111111111111111111111111111111';
const OTHER: Address = '0x2222222222222222222222222222222222222222';
const ACCOUNT: Address = '0x4444444444444444444444444444444444444444';
const BLUE_MARKET_ID: Hex = '0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836';
const MIDNIGHT_MARKET_ID: Hex =
  '0x168e31250e0008b50d2255a5ab85e0265acd6c12e4f9a1336134b36a65a47937';
const CHAIN_ID = 8453;

type RollArgs = ContractFunctionArgs<typeof BlueFallbackRollingAbi, 'nonpayable', 'roll'>;
type MidnightMarket = RollArgs[0];
type BlueMarketParams = RollArgs[1];

const MIDNIGHT_MARKET: MidnightMarket = {
  chainId: 8453n,
  midnight: MIDNIGHT,
  loanToken: USDC,
  collateralParams: [
    {
      token: CBBTC,
      lltv: 860_000_000_000_000_000n,
      liquidationCursor: 300_000_000_000_000_000n,
      oracle: ORACLE,
    },
  ],
  maturity: 1_785_510_000n,
  rcfThreshold: 3_000_000_000n,
  enterGate: zeroAddress,
  liquidatorGate: zeroAddress,
};

const BLUE_MARKET_PARAMS: BlueMarketParams = {
  loanToken: USDC,
  collateralToken: CBBTC,
  oracle: ORACLE,
  irm: IRM,
  lltv: 860_000_000_000_000_000n,
};

type Overrides = Partial<{
  midnightMarket: Partial<MidnightMarket>;
  blueMarketParams: Partial<BlueMarketParams>;
  assets: bigint;
}>;

const roll = (overrides: Overrides = {}) =>
  encodeFunctionData({
    abi: BlueFallbackRollingAbi,
    functionName: 'roll',
    args: [
      { ...MIDNIGHT_MARKET, ...overrides.midnightMarket },
      { ...BLUE_MARKET_PARAMS, ...overrides.blueMarketParams },
      USER,
      1_785_506_400n,
      1_785_510_000n,
      0n,
      0n,
      1_000_000n,
      overrides.assets ?? 25_000_000_000n,
    ],
  });

const tx = (data: Hex, overrides: Partial<TxPayload> = {}): TxPayload => ({
  kind: 'tx',
  to: DEPLOYMENT,
  data,
  value: 0n,
  ...overrides,
});

const ROLL_EVENT = getAbiItem({ abi: BlueFallbackRollingAbi, name: 'Roll' });

const rollLog = (
  overrides: Partial<{ address: string; user: Hex; midnightId: Hex }> = {},
): Log => ({
  address: overrides.address ?? DEPLOYMENT,
  topics: encodeEventTopics({
    abi: [ROLL_EVENT],
    args: {
      user: overrides.user ?? USER,
      midnightId: overrides.midnightId ?? MIDNIGHT_MARKET_ID,
      blueId: BLUE_MARKET_ID,
    },
  }) as Hex[],
  data: encodeAbiParameters(
    ROLL_EVENT.inputs.filter((input) => !input.indexed),
    [ACCOUNT, `0x${'ab'.repeat(32)}`, 25_000_000_000n, 30_000_000n, 0n],
  ),
});

const config: RollerValidatorConfig = {
  deployments: [DEPLOYMENT],
  blueMarkets: [BLUE_MARKET_ID],
  midnight: MIDNIGHT,
};
const validator = rollerValidator(config);
const valid = roll();
const USER_WORD = 10 + 64 * 6;

describe('rollerValidator readings', () => {
  const at = (payload: Payload, chainId = CHAIN_ID) => ({
    payload,
    context: { account: ACCOUNT, chainId },
  });

  itReadsAsRecorded(new URL('readings/roller.json', import.meta.url), validator, () => ({
    'a roll of the full debt into the configured market': at(tx(valid)),
    'a roll of the largest uint128 amount': at(tx(roll({ assets: maxUint128 }))),
    'a roll to the deployment in lower case': at(tx(valid, { to: DEPLOYMENT.toLowerCase() })),
    'a roll to another target': at(tx(valid, { to: MIDNIGHT })),
    'a roll carrying value': at(tx(valid, { value: 1n })),
    'another deployment function': at(
      tx(encodeFunctionData({ abi: BlueFallbackRollingAbi, functionName: 'MIDNIGHT' })),
    ),
    'a roll into an unconfigured Blue Market': at(
      tx(roll({ blueMarketParams: { lltv: 770_000_000_000_000_000n } })),
    ),
    'a roll between markets lending different tokens': at(
      tx(roll({ midnightMarket: { loanToken: WETH } })),
    ),
    'a roll out of a market on another chain': at(tx(roll({ midnightMarket: { chainId: 1n } }))),
    'a roll read on another chain': at(tx(valid), 1),
    'a roll out of another Midnight': at(tx(roll({ midnightMarket: { midnight: OTHER } }))),
    'a roll of no assets': at(tx(roll({ assets: 0n }))),
    'a roll of more than uint128': at(tx(roll({ assets: maxUint128 + 1n }))),
    'a roll with trailing bytes': at(tx(`${valid}00`)),
    'a roll cut short': at(tx(valid.slice(0, -64) as Hex)),
    'a typed payload': at({
      kind: 'typed',
      domain: { verifyingContract: DEPLOYMENT },
      types: {},
      primaryType: 'Roll',
      message: {},
    }),
  }));
});

describe('rollerValidator', () => {
  const read = (payload: Payload, chainId = CHAIN_ID) =>
    validator.read(payload, undefined, { account: ACCOUNT, chainId });

  it('claims only transactions to a configured deployment, in any address case', () => {
    expect(validator.claims(tx('0x', { to: DEPLOYMENT.toLowerCase() }))).toBe(true);
    expect(validator.claims(tx('0x', { to: MIDNIGHT }))).toBe(false);
    expect(validator.claims(tx('0x', { to: 'not-an-address' }))).toBe(false);
    expect(validator.claims({ kind: 'release', channel: 'api', message: {} })).toBe(false);
  });

  it('reads a roll into a configured Blue Market as creating nothing', () => {
    expect(read(tx(valid))).toStrictEqual({
      ok: true,
      creates: [],
      exposes: [],
      carries: [],
      retires: [],
      consumes: {},
    });
    expect(read(tx(roll({ assets: maxUint128 }))).ok).toBe(true);
  });

  it.each([
    ['a release', { kind: 'release', channel: 'api', message: {} }, 'only transactions are read'],
    ['another target', tx(valid, { to: MIDNIGHT }), 'not a configured deployment'],
    ['value attached', tx(valid, { value: 1n }), 'a roll carries no value'],
    [
      'another selector',
      tx(
        encodeFunctionData({
          abi: BlueFallbackRollingAbi,
          functionName: 'isConfig',
          args: [USER, BLUE_MARKET_ID],
        }),
      ),
      'not roll',
    ],
    [
      'an unconfigured Blue Market',
      tx(roll({ blueMarketParams: { lltv: 770_000_000_000_000_000n } })),
      'the Blue Market is not configured',
    ],
    [
      'a Midnight Market lending another token',
      tx(roll({ midnightMarket: { loanToken: WETH } })),
      'the markets lend different tokens',
    ],
    [
      'a Midnight Market on another chain',
      tx(roll({ midnightMarket: { chainId: 1n } })),
      'the Midnight Market is on another chain',
    ],
    [
      'a Midnight Market on another Midnight',
      tx(roll({ midnightMarket: { midnight: OTHER } })),
      'the Midnight Market is on another Midnight',
    ],
    ['zero assets', tx(roll({ assets: 0n })), 'a roll moves no assets'],
    ['assets past uint128', tx(roll({ assets: maxUint128 + 1n })), 'assets exceed uint128'],
    ['truncated calldata', tx(valid.slice(0, -64) as Hex), 'calldata does not decode'],
    ['a bare selector', tx(valid.slice(0, 10) as Hex), 'calldata does not decode'],
    ['trailing bytes', tx(`${valid}00`), 'calldata is not canonical'],
    [
      'an address word with dirty high bytes',
      tx(`${valid.slice(0, USER_WORD)}ff${valid.slice(USER_WORD + 2)}` as Hex),
      'calldata is not canonical',
    ],
    ['calldata that is not hex', tx(`${valid.slice(0, 10)}zz` as Hex), 'calldata does not decode'],
  ])('refuses %s', (_, payload, reason) => {
    expect(read(payload as Payload)).toStrictEqual({ ok: false, reason });
  });

  it('refuses a roll the kernel reads on another chain', () => {
    expect(read(tx(valid), 1)).toStrictEqual({
      ok: false,
      reason: 'the Midnight Market is on another chain',
    });
  });

  it("confirms a receipt only with the deployment's Roll log for the rolled position", () => {
    expect(validator.confirm(tx(valid), [rollLog()])).toBe(true);
    expect(
      validator.confirm(tx(valid, { to: DEPLOYMENT.toLowerCase() }), [
        { ...rollLog(), address: DEPLOYMENT.toLowerCase() },
      ]),
    ).toBe(true);
  });

  it.each([
    ['no log', []],
    ['a Roll log from another address', [rollLog({ address: MIDNIGHT })]],
    ['a Roll log for another user', [rollLog({ user: OTHER })]],
    ['a Roll log for another market', [rollLog({ midnightId: `0x${'01'.repeat(32)}` })]],
    [
      'a log that is not a Roll',
      [{ address: DEPLOYMENT, topics: [`0x${'02'.repeat(32)}`], data: '0x' }],
    ],
    ['a Roll log with malformed topics', [{ ...rollLog(), topics: [] }]],
  ])('does not confirm %s', (_, logs) => {
    expect(validator.confirm(tx(valid), logs)).toBe(false);
  });

  it('does not confirm a payload that is not a roll', () => {
    expect(validator.confirm(tx(`${valid}00`), [rollLog()])).toBe(false);
    expect(validator.confirm(tx('0x'), [rollLog()])).toBe(false);
  });

  it.each([
    ['no deployment', { ...config, deployments: [] }, 'no deployment is configured'],
    [
      'a malformed deployment',
      { ...config, deployments: ['0x1234'] },
      'a deployment is not an address',
    ],
    ['no Blue Market', { ...config, blueMarkets: [] }, 'no Blue Market is configured'],
    [
      'a Blue Market id of the wrong size',
      { ...config, blueMarkets: ['0x9103c3b4'] },
      'a Blue Market is not a 32-byte id',
    ],
    [
      'a Blue Market id that is not hex',
      { ...config, blueMarkets: ['market'] },
      'a Blue Market is not a 32-byte id',
    ],
    ['a malformed Midnight', { ...config, midnight: 'midnight' }, 'Midnight is not an address'],
  ])('refuses to build with %s', (_, malformed, reason) => {
    expect(() => rollerValidator(malformed as RollerValidatorConfig)).toThrow(
      new InvalidValidatorConfigError(reason),
    );
  });
});
