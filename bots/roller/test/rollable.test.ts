import type { Address } from 'viem';

import { getAddress, pad } from 'viem';
import { describe, expect, it } from 'vitest';

import type { RollingConfig } from '../src/discovery/configs';
import type { ConfigReading } from '../src/rollable';

import { configKey } from '../src/discovery/configs';
import {
  anyConfigPerPosition,
  decideRollable,
  oneConfigPerPosition,
  routesPerPosition,
  steadyReading,
} from '../src/rollable';
import {
  CBBTC,
  HOUR,
  lensOut,
  MATURITY,
  midnightMarket,
  optedIn,
  ROLLING,
  rollingConfig,
  USDC,
} from './fixtures';

const USER = getAddress('0x7d33e3565381147a60985107965c88a54fb658ab');
const OTHER_USER = getAddress('0x88f6337b0680c3bbb377100ab9dd08443757837b');
const WETH = getAddress('0x4200000000000000000000000000000000000006');

const LEAD = HOUR;
const POLICY = { lead: LEAD, minDebts: [{ loanToken: USDC, assets: 0n }] };
const IN_LEAD = MATURITY - 30n * 60n;
const DEBT = 13_132_618n;
const CONFIG = rollingConfig();

/** A cbBTC position, its second collateral, with debt inside the lead and Blue deep enough. */
const OUT = lensOut(CONFIG, {
  debt: DEBT,
  blockTimestamp: IN_LEAD,
  collateralBitmap: 0b10n,
  collateral: 21_428n,
  blueLiquidity: 276_000_000_000_000n,
  market: midnightMarket(MATURITY, [WETH, CBBTC]),
});

const reading = (
  config: Partial<RollingConfig> = {},
  out: Partial<Parameters<typeof lensOut>[1]> = {},
  { user = USER, deployment = ROLLING }: { user?: Address; deployment?: Address } = {},
): ConfigReading => {
  const opted = optedIn(user, rollingConfig(config), deployment);
  return { optedIn: opted, out: { ...OUT, configId: opted.configId, ...out } };
};

describe('decideRollable', () => {
  it('rolls an enabled, single-collateral, unlocked position with debt inside the lead', () => {
    const only = reading();
    expect(decideRollable([only], IN_LEAD, POLICY)).toStrictEqual({
      rollable: true,
      optedIn: only.optedIn,
      out: only.out,
      incentive: 0n,
    });
  });

  it('takes the config with the lowest incentive now when several cover it', () => {
    const steep = reading({ incentiveAtStart: 0n, incentiveAtEnd: 10n ** 16n });
    const flat = reading({
      start: CONFIG.start + 1n,
      incentiveAtStart: 10n ** 14n,
      incentiveAtEnd: 10n ** 14n,
    });
    const decision = decideRollable([steep, flat], IN_LEAD, POLICY);
    expect(decision.rollable && decision.optedIn).toStrictEqual(flat.optedIn);
    expect(decision.rollable && decision.incentive).toBe(10n ** 14n);
  });

  it('rounds the ramped incentive down, as roll does', () => {
    const ramp = reading({ incentiveAtStart: 0n, incentiveAtEnd: 7n });
    // 7 * (5.5h / 6h) = 6.41…, floored.
    expect(decideRollable([ramp], IN_LEAD, POLICY)).toMatchObject({
      rollable: true,
      incentive: 6n,
    });
  });

  it('skips an unreadable position', () => {
    expect(decideRollable([reading({}, { valid: false })], IN_LEAD, POLICY)).toStrictEqual({
      rollable: false,
      reason: 'unread',
    });
  });

  it.each([
    ['before the lead', MATURITY - LEAD - 1n],
    ['at maturity', MATURITY],
  ])('skips %s as outside_lead', (_, timestamp) => {
    expect(decideRollable([reading()], timestamp, POLICY)).toStrictEqual({
      rollable: false,
      reason: 'outside_lead',
    });
  });

  it('rolls from the first second of the lead, however long the lead', () => {
    const sixHours = { ...POLICY, lead: 6n * HOUR };
    expect(decideRollable([reading()], MATURITY - LEAD, POLICY).rollable).toBe(true);
    expect(decideRollable([reading()], MATURITY - 6n * HOUR, sixHours).rollable).toBe(true);
    expect(decideRollable([reading()], MATURITY - 6n * HOUR - 1n, sixHours)).toStrictEqual({
      rollable: false,
      reason: 'outside_lead',
    });
  });

  it('skips a debt below the floor of its loan token as below_floor, and rolls one at it', () => {
    const floored = { ...POLICY, minDebts: [{ loanToken: USDC, assets: DEBT }] };
    expect(decideRollable([reading({}, { debt: DEBT - 1n })], IN_LEAD, floored)).toStrictEqual({
      rollable: false,
      reason: 'below_floor',
    });
    expect(decideRollable([reading()], IN_LEAD, floored).rollable).toBe(true);
    expect(decideRollable([reading({}, { debt: 1n })], IN_LEAD, POLICY).rollable).toBe(true);
  });

  it("applies each loan token's own floor when several are configured", () => {
    const usdcFloor = { loanToken: USDC, assets: 10n };
    const wethFloor = { loanToken: WETH, assets: 1_000n };
    const weth = reading(
      {},
      {
        debt: 500n,
        market: midnightMarket(MATURITY, [WETH, CBBTC], { loanToken: WETH }),
        blueMarketParams: { ...OUT.blueMarketParams, loanToken: WETH },
      },
    );
    const usdc = reading({}, { debt: 500n });
    for (const minDebts of [
      [usdcFloor, wethFloor],
      [wethFloor, usdcFloor],
    ]) {
      const policy = { ...POLICY, minDebts };
      expect(decideRollable([usdc], IN_LEAD, policy).rollable).toBe(true);
      expect(decideRollable([weth], IN_LEAD, policy)).toStrictEqual({
        rollable: false,
        reason: 'below_floor',
      });
    }
  });

  it('skips a market lending a token no configured Blue Market lends as loan_mismatch', () => {
    const market = midnightMarket(MATURITY, [WETH, CBBTC], { loanToken: WETH });
    expect(decideRollable([reading({}, { market })], IN_LEAD, POLICY)).toStrictEqual({
      rollable: false,
      reason: 'loan_mismatch',
    });
  });

  it.each<[string, Partial<RollingConfig>, Partial<Parameters<typeof lensOut>[1]>]>([
    ['no_debt', {}, { debt: 0n }],
    ['config_disabled', {}, { isConfig: false }],
    ['window_closed', { start: IN_LEAD + 1n }, {}],
    ['window_closed', { start: CONFIG.start - 3_600n, end: IN_LEAD - 1n }, {}],
    ['unauthorized', {}, { midnightAuthorized: false }],
    ['unauthorized', {}, { blueAuthorized: false }],
    ['no_collateral', {}, { collateralBitmap: 0n, collateral: 0n }],
    ['multi_collateral', {}, { collateralBitmap: 0b11n, collateral: 0n }],
    ['collateral_mismatch', {}, { collateralBitmap: 0b1n }],
    ['loan_mismatch', {}, { blueMarketParams: { ...OUT.blueMarketParams, loanToken: WETH } }],
    ['locked', {}, { locked: true }],
    ['blue_illiquid', {}, { blueLiquidity: DEBT - 1n }],
  ])('skips %s', (reason, config, out) => {
    expect(decideRollable([reading(config, out)], IN_LEAD, POLICY)).toStrictEqual({
      rollable: false,
      reason,
    });
  });

  it('rolls through a liquid config when another config of the position is illiquid', () => {
    const dry = reading({ start: CONFIG.start + 1n }, { blueLiquidity: 0n });
    const liquid = reading({ incentiveAtStart: 1n, incentiveAtEnd: 1n });
    const decision = decideRollable([dry, liquid], IN_LEAD, POLICY);
    expect(decision.rollable && decision.optedIn).toStrictEqual(liquid.optedIn);
  });

  it('skips a position whose Blue Market can lend its debt but not the incentive on top', () => {
    const paying = (blueLiquidity: bigint) =>
      reading({ incentiveAtStart: 10n ** 16n, incentiveAtEnd: 10n ** 16n }, { blueLiquidity });
    const incentiveAssets = DEBT / 100n;
    expect(decideRollable([paying(DEBT + incentiveAssets - 1n)], IN_LEAD, POLICY)).toStrictEqual({
      rollable: false,
      reason: 'blue_illiquid',
    });
    expect(decideRollable([paying(DEBT + incentiveAssets)], IN_LEAD, POLICY).rollable).toBe(true);
  });

  it('passes over the cheapest config when only its incentive outruns its Blue Market', () => {
    const cheapButDry = reading(
      { start: CONFIG.start + 1n, incentiveAtStart: 10n ** 15n, incentiveAtEnd: 10n ** 15n },
      { blueLiquidity: DEBT },
    );
    const dearButLiquid = reading({ incentiveAtStart: 10n ** 16n, incentiveAtEnd: 10n ** 16n });
    const decision = decideRollable([cheapButDry, dearButLiquid], IN_LEAD, POLICY);
    expect(decision.rollable && decision.optedIn).toStrictEqual(dearButLiquid.optedIn);
  });
});

describe('oneConfigPerPosition', () => {
  const optedInOf = (config: Partial<RollingConfig>, user = USER) =>
    reading(config, {}, { user }).optedIn;

  it('keeps per position the open config with the lowest incentive now, ties by configKey', () => {
    const closed = optedInOf({ start: IN_LEAD + 1n, incentiveAtStart: 0n, incentiveAtEnd: 0n });
    const ramp = optedInOf({ incentiveAtStart: 0n, incentiveAtEnd: 12n });
    const flat = optedInOf({ incentiveAtStart: 10n, incentiveAtEnd: 10n });
    const twins = [
      optedInOf({ incentiveAtStart: 11n, incentiveAtEnd: 11n, minRollableAssets: 1n }),
      optedInOf({ incentiveAtStart: 11n, incentiveAtEnd: 11n, minRollableAssets: 2n }),
    ];
    const other = optedInOf({}, OTHER_USER);
    expect(oneConfigPerPosition([closed, ramp, flat, other], IN_LEAD)).toStrictEqual([flat, other]);
    const [first] = twins.toSorted((left, right) =>
      configKey(ROLLING, USER, left.configId) < configKey(ROLLING, USER, right.configId) ? -1 : 1,
    );
    expect(oneConfigPerPosition(twins.toReversed(), IN_LEAD)).toStrictEqual([first]);
    expect(oneConfigPerPosition(twins, IN_LEAD)).toStrictEqual([first]);
  });

  it('keeps each Blue Market its cheapest config, so a dearer liquid one still rolls', () => {
    const otherBlue = `0x${'b2'.repeat(32)}` as const;
    const dry = reading({ incentiveAtStart: 0n, incentiveAtEnd: 0n }, { blueLiquidity: 0n });
    const dryDearer = reading({ incentiveAtStart: 10n ** 15n, incentiveAtEnd: 10n ** 15n });
    const liquid = reading({
      blueId: otherBlue,
      incentiveAtStart: 10n ** 16n,
      incentiveAtEnd: 10n ** 16n,
    });
    const kept = oneConfigPerPosition([dry.optedIn, dryDearer.optedIn, liquid.optedIn], IN_LEAD);
    expect(kept).toStrictEqual([dry.optedIn, liquid.optedIn]);
    const decision = decideRollable([dry, liquid], IN_LEAD, POLICY);
    expect(decision.rollable && decision.optedIn).toStrictEqual(liquid.optedIn);
  });

  it('keeps each deployment its cheapest config, so an unauthorized one hides no other', () => {
    const otherDeployment = getAddress('0xcc1633bc00000000000000000000000000000001');
    const revoked = reading({}, { midnightAuthorized: false });
    const working = reading(
      { incentiveAtStart: 10n ** 16n, incentiveAtEnd: 10n ** 16n },
      {},
      { user: USER, deployment: otherDeployment },
    );
    expect(revoked.out.isConfig).toBe(true);
    const kept = oneConfigPerPosition([revoked.optedIn, working.optedIn], IN_LEAD);
    expect(kept).toStrictEqual([revoked.optedIn, working.optedIn]);
    const decision = decideRollable([revoked, working], IN_LEAD, POLICY);
    expect(decision.rollable && decision.optedIn).toStrictEqual(working.optedIn);
  });
});

describe('anyConfigPerPosition', () => {
  it('keeps one config per position by configKey, whatever its window', () => {
    const later = reading({ start: MATURITY - 3_600n }).optedIn;
    const now = reading().optedIn;
    const [first] = [later, now].toSorted((left, right) =>
      configKey(ROLLING, USER, left.configId) < configKey(ROLLING, USER, right.configId) ? -1 : 1,
    );
    expect(anyConfigPerPosition([later, now])).toStrictEqual([first]);
    expect(anyConfigPerPosition([now, later])).toStrictEqual([first]);
    expect(anyConfigPerPosition([later])).toStrictEqual([later]);
  });
});

describe('steadyReading', () => {
  const ramp = optedIn(
    USER,
    rollingConfig({ incentiveAtStart: 10n ** 16n, incentiveAtEnd: 2n * 10n ** 16n }),
  );
  const steady = (blueLiquidity: bigint, at = IN_LEAD) =>
    steadyReading(ramp, { ...OUT, blueLiquidity }, at);
  /** What the roll could borrow at the ends of the ramp, 1% and 2%; at `IN_LEAD` it needs about 1.92%. */
  const least = DEBT + DEBT / 100n;
  const most = DEBT + DEBT / 50n;
  /** 1.87%: enough at the lead's start, where the ramp is at about 1.83%, not at `IN_LEAD`'s 1.92%. */
  const between = DEBT + (DEBT * 187n) / 10_000n;

  it('reads the same while liquidity moves inside the ramp without changing the decision', () => {
    expect(steady(most - 1n)).toStrictEqual(steady(10n ** 30n));
    expect(steady(least + 1n)).toStrictEqual(steady(0n));
  });

  it('cuts liquidity at its own read time, so the ramp passing it flips the reading', () => {
    const early = steady(between, MATURITY - LEAD);
    const late = steady(between, IN_LEAD);
    expect(early.blueLiquidity).toBe(most);
    expect(late.blueLiquidity).toBe(0n);
    expect(decideRollable([{ optedIn: ramp, out: early }], MATURITY - LEAD, POLICY).rollable).toBe(
      true,
    );
    expect(decideRollable([{ optedIn: ramp, out: late }], IN_LEAD, POLICY)).toStrictEqual({
      rollable: false,
      reason: 'blue_illiquid',
    });
  });

  it('decides as the raw reading would, at the time it was read', () => {
    for (const blueLiquidity of [
      0n,
      least - 1n,
      least,
      least + 1n,
      between,
      most - 1n,
      most,
      10n ** 30n,
    ])
      for (const at of [ramp.config.start, IN_LEAD, MATURITY - LEAD, MATURITY - 1n, MATURITY]) {
        const raw = { optedIn: ramp, out: { ...OUT, blueLiquidity } };
        const kept = { optedIn: ramp, out: steady(blueLiquidity, at) };
        expect(decideRollable([kept], at, POLICY)).toStrictEqual(
          decideRollable([raw], at, POLICY).rollable
            ? { ...decideRollable([raw], at, POLICY), out: kept.out }
            : decideRollable([raw], at, POLICY),
        );
      }
  });
});

describe('routesPerPosition', () => {
  it('keeps per Blue Market the dearest config whose window overlaps the rolling window', () => {
    const otherBlue = pad('0x0c', { size: 32 });
    const expired = reading({ end: MATURITY - 2n * HOUR }).optedIn;
    const late = reading({ start: MATURITY }).optedIn;
    const dear = reading({ incentiveAtStart: 2n, incentiveAtEnd: 0n }).optedIn;
    const cheap = reading({ incentiveAtEnd: 1n }).optedIn;
    const elsewhere = reading({ blueId: otherBlue, incentiveAtEnd: 5n }).optedIn;
    expect(
      routesPerPosition([expired, late, cheap, dear, elsewhere], MATURITY - HOUR, MATURITY),
    ).toStrictEqual([dear, elsewhere]);
  });
});
