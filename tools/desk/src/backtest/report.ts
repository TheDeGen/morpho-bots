import type { Replay } from './replay';
import type { BacktestResult } from './simulation';

const YEAR = 31_536_000;

type Period = Pick<Replay, 'start' | 'end'> & { capital: number };

const total = (values: readonly number[]) => values.reduce((sum, value) => sum + value, 0);

/** The figures a person compares strategies by. Rates are simple annual fractions. */
export const summarize = (result: BacktestResult, period: Period) => {
  const annual = (equity: number) =>
    ((equity / period.capital - 1) * YEAR) / (period.end - period.start);
  const { portfolio, curve } = result;
  let peak = period.capital;
  let drawdown = 0;
  for (const { equity } of curve) {
    peak = Math.max(peak, equity);
    drawdown = Math.max(drawdown, 1 - equity / peak);
  }
  const volume = (makerBuys: boolean) =>
    total(
      portfolio.fills.filter((fill) => fill.makerBuys === makerBuys).map((fill) => fill.assets),
    );
  return {
    profit: result.equity - period.capital,
    rate: annual(result.equity),
    exitRate: annual(result.liquidation),
    blueRate: annual(result.benchmark),
    drawdown,
    lentShare: total(curve.map((point) => point.lent / point.equity)) / Math.max(1, curve.length),
    lent: volume(true),
    resold: volume(false),
  };
};

const percent = (value: number) => `${(value * 100).toFixed(2)}%`;
const dollars = (value: number) => `$${value.toFixed(2)}`;

/** Renders one backtest for the terminal. */
export const renderReport = (result: BacktestResult, period: Period) => {
  const figures = summarize(result, period);
  const { interest, carry, resaleGain, redemptionGain, badDebt, gas } = result.portfolio;
  return [
    `Annual return       ${percent(figures.rate)} (Blue alone: ${percent(figures.blueRate)})`,
    `If sold at the end  ${percent(figures.exitRate)}`,
    `Profit              ${dollars(figures.profit)}`,
    `  Blue yield        ${dollars(interest)}`,
    `  Loan interest     ${dollars(carry)}`,
    `  Resale gains      ${dollars(resaleGain)}`,
    `  Early redemptions ${dollars(redemptionGain)}`,
    `  Bad debt          ${dollars(badDebt)}`,
    `  Gas               ${dollars(gas)} for ${result.publications} publications`,
    `Lent, then resold   ${dollars(figures.lent)}, ${dollars(figures.resold)}`,
    `Capital lent        ${percent(figures.lentShare)} on average`,
    `Largest drawdown    ${percent(figures.drawdown)}`,
  ].join('\n');
};
