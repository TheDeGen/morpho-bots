import { describe, expect, it } from 'vitest';

import { RepaidCash } from '../src/repaid-cash';
import { cashSchema } from '../src/venue';
import { MARKET, T0 } from './fixtures';

describe('RepaidCash', () => {
  it('adds repayments, subtracts withdrawals and never goes below nothing', () => {
    const cash = new RepaidCash();
    expect(cash.knows(MARKET)).toBe(false);
    cash.observe({ market: MARKET, units: 500 });
    cash.observe({ market: MARKET, units: -200 });
    expect(cash.at(MARKET)).toBe(300);
    cash.observe({ market: MARKET, units: -400 });
    expect(cash.at(MARKET)).toBe(0);
    cash.observe({ market: MARKET, units: 150 });
    expect(new RepaidCash(cash.snapshot()).at(MARKET)).toBe(50);
  });
});

describe('cashSchema', () => {
  const event = (event_type: string, data: object) =>
    cashSchema.parse({ market_id: MARKET, event_type, created_at: T0, data });

  it('counts what borrowers and liquidators repay, and lenders withdraw', () => {
    expect(event('exit_borrow_primary', { units: '5000000' }).units).toBe(5);
    expect(event('partial_liquidation', { repaid_units: '3000000' }).units).toBe(3);
    expect(event('exit_lend_primary', { units: '2000000' }).units).toBe(-2);
  });
});
