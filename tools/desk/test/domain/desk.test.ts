import type { DeskView, Strategy } from '@repo/fixed-income';

import { describe, expect, it } from 'vitest';

import type { DeskRules, DeskState } from '../../src/domain/desk';

import { RIVALS } from '../../src/backtest/engine';
import { SimulatedDesk } from '../../src/domain/desk';
import { DAY, MARKET, marketRecord, T0 } from '../fixtures';

const markets = [marketRecord()];
const lend =
  (rate: number): Strategy =>
  () => [{ market: MARKET, makerBuys: true, rate, units: 1_000 }];

const view = (time: number): DeskView => ({
  time,
  cash: 10_000,
  equity: 10_000,
  floatingRate: 0.04,
  floatingAverage: 0.04,
  markets: [],
});

const take = (t: number) => ({ t, market: MARKET, makerBuys: true, units: 100, price: 0.9 });

const rules = { ...RIVALS.passive, requoteInterval: 300, refillShare: 0 };
const newDesk = (strategy: Strategy, state?: DeskState, overrides: Partial<DeskRules> = {}) =>
  new SimulatedDesk(
    strategy,
    { ...rules, ...overrides },
    { start: T0, markets, ...(state ? { state } : {}) },
  );

describe('SimulatedDesk', () => {
  it('pays to publish only when its quotes change', () => {
    const rates = [0.06, 0.0601, 0.08];
    const desk = newDesk(() => lend(rates.shift()!)(view(T0)));
    desk.decide(view(T0));
    desk.decide(view(T0 + 300));
    expect(desk.publications).toBe(1);
    desk.decide(view(T0 + 600));
    expect(desk.publications).toBe(2);
    expect(desk.portfolio.gas).toBeCloseTo(2 * RIVALS.passive.gas, 12);
  });

  it('waits between publications, however much the market moves', () => {
    const rates = [0.06, 0.08, 0.1];
    const desk = newDesk(() => lend(rates.shift()!)(view(T0)));
    desk.decide(view(T0));
    desk.decide(view(T0 + 299));
    expect(desk.publications).toBe(1);
    desk.decide(view(T0 + 300));
    expect(desk.publications).toBe(2);
  });

  it('keeps the old quote takeable until the new one is published', () => {
    const rates = [0.06, 2];
    const desk = newDesk(() => lend(rates.shift()!)(view(T0)));
    desk.decide(view(T0));
    desk.decide(view(T0 + 300));
    desk.offer(take(T0 + 330));
    desk.offer(take(T0 + 400));
    expect(desk.portfolio.fills.map((fill) => fill.t)).toEqual([T0 + 330]);
  });

  it('carries on from a saved state as if it had never stopped', () => {
    const whole = newDesk(lend(0.06));
    whole.decide(view(T0));
    whole.offer(take(T0 + 100));
    const saved = JSON.parse(JSON.stringify(whole.snapshot())) as DeskState;
    const resumed = newDesk(lend(0.06), saved);
    for (const desk of [whole, resumed]) {
      desk.offer(take(T0 + 200));
      desk.settle(T0 + 30 * DAY, 0.04);
    }
    expect(resumed.snapshot()).toEqual(whole.snapshot());
    expect(resumed.portfolio.fills).toHaveLength(2);
  });

  it('keeps counting how long a rate has stood when it republishes the rest', () => {
    const [second, third] = [T0 + 300, T0 + 600];
    let units = 1_000;
    const desk = newDesk(() => [{ market: MARKET, makerBuys: true, rate: 0.06, units }]);
    desk.decide(view(T0));
    units = 2_000;
    desk.decide(view(second));
    expect(desk.publications).toBe(2);
    expect(desk.resting[0]).toMatchObject({ from: second + 60, since: T0 + 60 });
    desk.offer(take(third));
    expect(desk.resting[0]?.units).toBeLessThan(2_000);
  });

  it('remembers across a restart where rivals have beaten it', () => {
    const cautious = { rivalReaction: 3_600 };
    const first = newDesk(lend(0.06), undefined, cautious);
    first.decide(view(T0));
    first.offer(take(T0 + 100));
    const resumed = newDesk(lend(0.06), first.snapshot(), cautious);
    resumed.offer(take(T0 + 200));
    expect(resumed.portfolio.fills).toHaveLength(1);
    resumed.offer(take(T0 + 3_800));
    expect(resumed.portfolio.fills).toHaveLength(2);
  });

  it('refills an offer that ran out before new prices are due, at the standing one', () => {
    const rates = [0.06, 0.08, 0.1, 0.12];
    const overrides = { requoteInterval: 14_400, refillShare: 0.25, latency: 0, gas: 0 };
    const desk = newDesk(() => lend(rates.shift()!)(view(T0)), undefined, overrides);
    desk.decide(view(T0));
    desk.offer({ ...take(T0 + 60), units: 500 });
    desk.decide(view(T0 + 300));
    expect(desk.publications).toBe(1);
    desk.offer({ ...take(T0 + 360), units: 500 });
    const resumed = newDesk(() => lend(rates.shift()!)(view(T0)), desk.snapshot(), overrides);
    resumed.decide(view(T0 + 600));
    expect(resumed.publications).toBe(2);
    expect(resumed.resting).toMatchObject([{ rate: 0.06, units: 1_000 }]);
    resumed.decide(view(T0 + 14_400));
    expect(resumed.resting).toMatchObject([{ rate: 0.12 }]);
  });

  it('shares one cap among the buys it publishes together', () => {
    const other = marketRecord({ id: `0x${'22'.repeat(32)}` });
    const buy = { makerBuys: true, rate: 0.06, units: 1_000 };
    const strategy = () => [MARKET, other.id].map((market) => ({ ...buy, market }));
    const desk = new SimulatedDesk(
      strategy,
      { ...rules, latency: 0 },
      { start: T0, markets: [...markets, other] },
    );
    desk.decide(view(T0));
    desk.offer({ ...take(T0 + 60), units: 400 });
    const [taken, left] = desk.resting;
    expect(taken!.units).toBeLessThan(700);
    expect(left!.units).toBe(taken!.units);
  });
});
