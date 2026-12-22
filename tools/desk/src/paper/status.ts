import type { Saved } from './state';

const HOUR = 3_600;
const DAY = 24 * HOUR;
const YEAR = 365 * DAY;
/** Rounds come every five minutes, so silence this long means the desk is stuck or stopped. */
const STALE_SECONDS = HOUR;

const dollars = (value: number) => `${value < 0 ? '-' : ''}$${Math.abs(value).toFixed(2)}`;
const percent = (value: number) => `${(value * 100).toFixed(2)}%`;
const moment = (time: number) => `${new Date(time * 1000).toISOString().slice(0, 16)}Z`;

/** The figures that say how a paper desk is doing against Blue. */
export const paperFigures = ({ started, capital, benchmark, desk }: Saved) => {
  const { portfolio, time } = desk;
  const lent = portfolio.positions.reduce((sum, [, held]) => sum + held.value, 0);
  const equity = portfolio.cash + lent;
  const annual = (value: number) =>
    time > started ? ((value / capital - 1) * YEAR) / (time - started) : 0;
  return {
    days: (time - started) / DAY,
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
    `  Earned         ${dollars(portfolio.interest)} Blue yield, ${dollars(portfolio.carry)} loan interest, ${dollars(portfolio.resaleGain)} resale gains`,
    `  Gas            ${dollars(portfolio.gas)} for ${desk.publications} publications`,
    `  Lent now       ${dollars(figures.lent)} of ${dollars(figures.equity)}, ${portfolio.fills.length} fills so far`,
    ...loans,
    ...finds
      .slice(0, 3)
      .map(
        (find) =>
          `    seen ${moment(find.t)}: ${find.kind} in ${find.market.slice(0, 10)}, worth ${dollars(find.gain)}`,
      ),
  ].join('\n');
};
