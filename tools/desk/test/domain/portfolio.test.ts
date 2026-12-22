import { describe, expect, it } from 'vitest';

import { Portfolio } from '../../src/domain/portfolio';
import { YEAR } from '../../src/domain/rates';
import { MARKET, T0 } from '../fixtures';

const lend = (portfolio: Portfolio, units: number, assets: number) =>
  portfolio.buy({ t: T0, market: MARKET, units, assets });

describe('Portfolio', () => {
  it('earns the floating yield on idle cash alone', () => {
    const portfolio = new Portfolio(1_000);
    portfolio.accrue(0.05, YEAR);
    expect(portfolio.cash).toBeCloseTo(1_050, 9);
    expect(portfolio.interest).toBeCloseTo(50, 9);
  });

  it('accretes a loan to par and redeems it without a further gain', () => {
    const portfolio = new Portfolio(1_000);
    lend(portfolio, 1_000, 980);
    expect(portfolio.equity).toBe(1_000);
    portfolio.accrete(MARKET, 50, 100);
    expect(portfolio.lent).toBeCloseTo(990, 9);
    portfolio.accrete(MARKET, 50, 50);
    portfolio.redeem(MARKET, T0 + 100);
    expect(portfolio.cash).toBeCloseTo(1_020, 9);
    expect(portfolio.carry).toBeCloseTo(20, 9);
    expect(portfolio.positions.size).toBe(0);
  });

  it('books a resale against accrued value, leaving the rest of the loan', () => {
    const portfolio = new Portfolio(1_000);
    lend(portfolio, 1_000, 980);
    portfolio.sell({ t: T0, market: MARKET, units: 500, assets: 495 });
    expect(portfolio.resaleGain).toBeCloseTo(5, 9);
    expect(portfolio.position(MARKET)).toEqual({ units: 500, value: 490 });
  });

  it('writes a slashed loan down by the unpaid share', () => {
    const portfolio = new Portfolio(1_000);
    lend(portfolio, 1_000, 900);
    portfolio.slash(MARKET, 0.1);
    expect(portfolio.position(MARKET)).toEqual({ units: 900, value: 810 });
    expect(portfolio.badDebt).toBe(90);
  });

  it('attributes every unit of profit to exactly one source', () => {
    const portfolio = new Portfolio(1_000);
    lend(portfolio, 800, 780);
    portfolio.accrue(0.05, 1_000_000);
    portfolio.accrete(MARKET, 10, 40);
    portfolio.sell({ t: T0, market: MARKET, units: 300, assets: 296 });
    portfolio.slash(MARKET, 0.05);
    portfolio.spendGas(0.5);
    const { interest, carry, resaleGain, badDebt, gas } = portfolio;
    expect(portfolio.equity).toBeCloseTo(1_000 + interest + carry + resaleGain - badDebt - gas, 9);
  });
});
