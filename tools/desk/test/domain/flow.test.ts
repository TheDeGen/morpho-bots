import { describe, expect, it } from 'vitest';

import { FlowMemory } from '../../src/domain/flow';
import { priceAt } from '../../src/domain/rates';
import { DAY, MARKET, T0 } from '../fixtures';

const SECONDS = 60 * DAY;
const take = (t: number, rate: number, dollars = 1_000) => {
  const price = priceAt(rate, SECONDS);
  return { t, market: MARKET, makerBuys: false, units: dollars / price, price };
};

describe('FlowMemory', () => {
  it('knows nothing of a side that never traded', () => {
    const memory = new FlowMemory();
    memory.observe(take(T0, 0.03), SECONDS);
    expect(memory.at(MARKET, true, T0)).toBeUndefined();
  });

  it('settles at the pace and rate of a steady flow', () => {
    const memory = new FlowMemory();
    for (let hour = 0; hour < 60 * 24; hour += 1)
      memory.observe(take(T0 + hour * 3_600, 0.03, 100), SECONDS);
    const flow = memory.at(MARKET, false, T0 + 60 * DAY)!;
    expect(flow.perDay).toBeCloseTo(2_400, -2);
    expect(flow.rate).toBeCloseTo(0.03, 9);
  });

  it('forgets by half in three days, but not the rate', () => {
    const memory = new FlowMemory();
    memory.observe(take(T0, 0.03), SECONDS);
    const now = memory.at(MARKET, false, T0)!;
    const later = memory.at(MARKET, false, T0 + 3 * DAY)!;
    expect(later.perDay).toBeCloseTo(now.perDay / 2, 9);
    expect(later.rate).toBeCloseTo(0.03, 9);
  });

  it('weighs rates by size and by how recent they are', () => {
    const memory = new FlowMemory();
    memory.observe(take(T0, 0.02, 1_000), SECONDS);
    memory.observe(take(T0, 0.04, 3_000), SECONDS);
    expect(memory.at(MARKET, false, T0)!.rate).toBeCloseTo(0.035, 9);
    memory.observe(take(T0 + 30 * DAY, 0.05, 4_000), SECONDS);
    expect(memory.at(MARKET, false, T0 + 30 * DAY)!.rate).toBeCloseTo(0.05, 4);
  });

  it('carries on from a saved state', () => {
    const memory = new FlowMemory();
    memory.observe(take(T0, 0.02), SECONDS);
    const resumed = new FlowMemory(JSON.parse(JSON.stringify(memory.snapshot())));
    expect(resumed.at(MARKET, false, T0 + DAY)).toEqual(memory.at(MARKET, false, T0 + DAY));
  });
});
