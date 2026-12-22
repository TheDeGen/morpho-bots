import { appendFile, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

import type { MarketRecord } from '../data/types';
import type { DeskRules, DeskState } from '../domain/desk';
import type { DeskConfig } from '../domain/strategy';
import type { DeskView } from '../domain/types';
import type { LiveBook } from './live';

import { SimulatedDesk } from '../domain/desk';
import { deskStrategy } from '../domain/strategy';
import { DeskApiError, DeskDatasetError } from '../errors';
import { readBooks, readFloating, readOpenMarkets, readTakes } from './live';

/** The API reports a take some seconds after its block, so each poll stops short of now. */
const SETTLE_SECONDS = 30;

type PaperOptions = {
  directory: string;
  config: DeskConfig;
  rules: DeskRules;
  /** Seconds between decisions. */
  interval: number;
  /** Decisions to make before stopping, or unlimited when absent. */
  rounds?: number;
  log: (line: string) => void;
};

/** What a paper desk keeps between runs. */
type Saved = {
  started: number;
  /** What the starting capital would be worth had it stayed in Blue. */
  benchmark: number;
  desk: DeskState;
  /** Markets the desk has seen, so that a loan outlives its Market's listing. */
  markets: readonly MarketRecord[];
};

const isMissing = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

const load = async (file: string): Promise<Saved | undefined> => {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as Saved;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new DeskDatasetError(`unreadable paper state: ${file}`, { cause: error });
  }
};

/** Replaces the file in one step, so a crash can't leave half of it. */
const save = async (file: string, saved: Saved) => {
  await writeFile(`${file}.next`, JSON.stringify(saved));
  await rename(`${file}.next`, file);
};

const viewOf = (
  desk: SimulatedDesk,
  market: { markets: readonly MarketRecord[]; books: readonly LiveBook[] },
  floating: Pick<DeskView, 'floatingRate' | 'floatingAverage'>,
): DeskView => {
  const books = new Map(market.books.map((book) => [book.market, book]));
  const { portfolio, time } = desk;
  return {
    time,
    cash: portfolio.cash,
    equity: portfolio.equity,
    ...floating,
    markets: market.markets.map(({ id, maturity, tickGranularity }) => {
      const { bestBidTick, bestAskTick } = books.get(id) ?? {};
      return {
        id,
        secondsToMaturity: maturity - time,
        tickGranularity,
        position: portfolio.position(id),
        ...(bestBidTick === undefined ? {} : { bestBidTick }),
        ...(bestAskTick === undefined ? {} : { bestAskTick }),
      };
    }),
  };
};

const summary = (desk: SimulatedDesk, benchmark: number) => {
  const { portfolio } = desk;
  const buys = desk.resting.filter((quote) => quote.makerBuys).length;
  return [
    new Date(desk.time * 1000).toISOString(),
    `equity ${portfolio.equity.toFixed(2)}`,
    `blue ${benchmark.toFixed(2)}`,
    `lent ${portfolio.lent.toFixed(2)}`,
    `fills ${portfolio.fills.length}`,
    `offers ${buys} buy ${desk.resting.length - buys} sell`,
  ].join('  ');
};

/** One decision: bring the desk up to date with real takes, then requote against real books. */
const playRound = async (saved: Saved | undefined, options: PaperOptions): Promise<Saved> => {
  const now = Math.floor(Date.now() / 1000) - SETTLE_SECONDS;
  const { config, rules, directory } = options;
  const [open, books, floating] = await Promise.all([
    readOpenMarkets(now, config.maximumDays),
    readBooks(now, config.maximumDays),
    readFloating(),
  ]);
  const known = new Map([...(saved?.markets ?? []), ...open].map((market) => [market.id, market]));
  const desk = new SimulatedDesk(deskStrategy(config), rules, {
    start: now,
    markets: [...known.values()],
    ...(saved ? { state: saved.desk } : {}),
  });
  const from = desk.time;
  const before = desk.portfolio.fills.length;
  const takes = now > from ? await readTakes([...known.values()], from, now) : [];
  for (const take of takes) desk.offer(take);
  desk.settle(now, floating.floatingRate);
  desk.decide(viewOf(desk, { markets: open, books }, floating));
  const growth = (1 + floating.floatingRate) ** ((now - from) / 31_536_000);
  const benchmark = (saved?.benchmark ?? rules.capital) * growth;
  await appendFile(
    path.join(directory, 'journal.ndjson'),
    `${JSON.stringify({ t: now, floating, books, takes, resting: desk.resting })}\n`,
  );
  for (const fill of desk.portfolio.fills.slice(before))
    options.log(
      `  ${fill.makerBuys ? 'lent' : 'resold'} ${fill.assets.toFixed(2)} USDC in ${fill.market.slice(0, 10)}`,
    );
  options.log(summary(desk, benchmark));
  const held = desk.portfolio.positions;
  const markets = [...known.values()].filter(
    (market) => market.maturity > now || held.has(market.id),
  );
  return { started: saved?.started ?? now, benchmark, desk: desk.snapshot(), markets };
};

/**
 * Trades on paper against the live venue: real books, real takes, simulated fills by the same
 * rules as the backtest. It holds no key and sends nothing.
 */
export const paperTrade = async (options: PaperOptions) => {
  await mkdir(options.directory, { recursive: true });
  const file = path.join(options.directory, 'state.json');
  let saved = await load(file);
  for (let round = 1; options.rounds === undefined || round <= options.rounds; round += 1) {
    if (round > 1) await sleep(options.interval * 1000);
    try {
      saved = await playRound(saved, options);
      await save(file, saved);
    } catch (error) {
      if (!(error instanceof DeskApiError)) throw error;
      options.log(`skipped a round: ${error.message}`);
    }
  }
};
