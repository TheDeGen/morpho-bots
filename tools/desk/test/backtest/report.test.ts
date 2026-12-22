import { expect, it } from 'vitest';

import { summarize } from '../../src/backtest/report';
import { Portfolio } from '../../src/domain/portfolio';
import { MARKET, T0 } from '../fixtures';

const YEAR = 31_536_000;

it('annualizes profit and finds the deepest fall from a peak', () => {
  const portfolio = new Portfolio(1_000);
  portfolio.buy({ t: T0, market: MARKET, units: 510, assets: 500 });
  portfolio.sell({ t: T0, market: MARKET, units: 51, assets: 50.5 });
  const figures = summarize(
    {
      portfolio,
      equity: 1_050,
      liquidation: 1_040,
      benchmark: 1_020,
      publications: 1,
      curve: [
        { t: T0, equity: 1_000, lent: 0 },
        { t: T0, equity: 1_100, lent: 1_100 },
        { t: T0, equity: 990, lent: 495 },
      ],
    },
    { start: T0, end: T0 + YEAR / 2, capital: 1_000 },
  );
  expect(figures.rate).toBeCloseTo(0.1, 12);
  expect(figures.exitRate).toBeCloseTo(0.08, 12);
  expect(figures.blueRate).toBeCloseTo(0.04, 12);
  expect(figures.drawdown).toBeCloseTo(0.1, 12);
  expect(figures.lentShare).toBeCloseTo(0.5, 12);
  expect(figures).toMatchObject({ lent: 500, resold: 50.5, profit: 50 });
});
