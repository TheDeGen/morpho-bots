import type { Saved } from './state';

const HOUR = 3_600;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
const YEAR = 365 * DAY;
const RATE_POINT = 0.01;
/** Rounds come every five minutes, so silence this long means the desk is stuck or stopped. */
const STALE_SECONDS = HOUR;

const dollars = (value: number) => `${value < 0 ? '-' : ''}$${Math.abs(value).toFixed(2)}`;
const percent = (value: number) => `${(value * 100).toFixed(2)}%`;
const moment = (time: number) => `${new Date(time * 1000).toISOString().slice(0, 16)}Z`;

/** The figures that say how a paper desk is doing against Blue. */
export const paperFigures = ({ started, capital, benchmark, desk, markets }: Saved) => {
  const { portfolio, time } = desk;
  const lent = portfolio.positions.reduce((sum, [, held]) => sum + held.value, 0);
  const equity = portfolio.cash + lent;
  const annual = (value: number) =>
    time > started ? ((value / capital - 1) * YEAR) / (time - started) : 0;
  const maturities = new Map(markets.map((market) => [market.id, market.maturity]));
  const exposure = portfolio.positions.reduce(
    (sum, [id, held]) => sum + (held.value * Math.max(0, (maturities.get(id) ?? 0) - time)) / YEAR,
    0,
  );
  const traded = portfolio.fills.reduce((sum, fill) => sum + fill.assets, 0);
  const { taken, won } = desk.contest ?? { taken: 0, won: 0 };
  return {
    days: (time - started) / DAY,
    /** Loss in value if every rate rose by one point. */
    rateRisk: exposure * RATE_POINT,
    /** How many times a week the desk's equity changes hands. */
    turnover: time > started ? (traded / equity) * (WEEK / (time - started)) : 0,
    winRate: taken === 0 ? 0 : won / taken,
    equity,
    lent,
    profit: equity - capital,
    overBlue: equity - benchmark,
    rate: annual(equity),
    blueRate: annual(benchmark),
  };
};

/** Renders one paper desk for the terminal. */
export const renderStatus = (name: string, saved: Saved, now: number) => {
  const figures = paperFigures(saved);
  const { desk, markets, finds = [] } = saved;
  const { portfolio } = desk;
  const maturities = new Map(markets.map((market) => [market.id, market.maturity]));
  const loans = portfolio.positions
    .map(([id, held]) => ({ id, value: held.value, maturity: maturities.get(id) ?? 0 }))
    .toSorted((left, right) => left.maturity - right.maturity)
    .map(
      ({ id, value, maturity }) =>
        `    ${id.slice(0, 10)}  ${dollars(value)}, due ${moment(maturity).slice(0, 10)}`,
    );
  const earners = [...(portfolio.profits ?? [])]
    .toSorted(([, left], [, right]) => right - left)
    .slice(0, 3)
    .map(([id, profit]) => `    ${id.slice(0, 10)}  earned ${dollars(profit)}`);
  const minutes = Math.round((now - desk.time) / 60);
  const warning = now - desk.time > STALE_SECONDS ? '  NOT UPDATING: check its log' : '';
  const annual =
    figures.days < 1
      ? 'shown after the first day'
      : `${percent(figures.rate)} (Blue alone: ${percent(figures.blueRate)})`;
  return [
    `${name}: ${figures.days.toFixed(1)} days, updated ${minutes} min ago${warning}`,
    `  Profit         ${dollars(figures.profit)}, ${dollars(figures.overBlue)} against Blue alone`,
    `  Annual return  ${annual}`,
    `  Earned         ${dollars(portfolio.interest)} Blue yield, ${dollars(portfolio.carry)} loan interest, ${dollars(portfolio.resaleGain)} resale gains, ${dollars(portfolio.redemptionGain ?? 0)} early redemptions`,
    `  Gas            ${dollars(portfolio.gas)} for ${desk.publications} publications`,
    `  Lent now       ${dollars(figures.lent)} of ${dollars(figures.equity)}, ${portfolio.fills.length} fills so far`,
    ...loans,
    `  Trading        won ${percent(figures.winRate)} of what was taken beside its offers, turned over ${figures.turnover.toFixed(1)}x a week`,
    `  Rate risk      loses ${dollars(figures.rateRisk)} if rates rise one point`,
    ...earners,
    ...finds
      .slice(0, 3)
      .map(
        (find) =>
          `    seen ${moment(find.t)}: ${find.kind} in ${find.market.slice(0, 10)}, worth ${dollars(find.gain)}`,
      ),
  ].join('\n');
};
