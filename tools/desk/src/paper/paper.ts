import type { Hex } from 'viem';

import { mkdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import type { MarketRecord } from '../data/types';
import type { DeskRules } from '../domain/desk';
import type { Fill } from '../domain/portfolio';
import type { DeskConfig } from '../domain/strategy';
import type { DeskView } from '../domain/types';
import type { ScannedBook } from '../scan/opportunities';
import type { Saved } from './state';

import { SimulatedDesk } from '../domain/desk';
import { FlowMemory } from '../domain/flow';
import { deskStrategy, fairRate } from '../domain/strategy';
import { marketViewOf } from '../domain/view';
import { DeskApiError } from '../errors';
import { findOpportunities } from '../scan/opportunities';
import { readBooks, readFloating, readOpenMarkets, readTakes } from './live';
import { appendJournal, loadState, rememberFinds, saveState } from './state';

/** The API reports a take some seconds after its block, so each poll stops short of now. */
const SETTLE_SECONDS = 30;

/** How much history a new desk reads to learn where loans resell. */
const MEMORY_SECONDS = 7 * 86_400;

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

const viewOf = (
  desk: SimulatedDesk,
  market: { open: readonly MarketRecord[]; books: readonly ScannedBook[]; memory: FlowMemory },
  floating: Pick<DeskView, 'floatingRate' | 'floatingAverage'>,
): DeskView => {
  const { memory } = market;
  const books = new Map(market.books.map((book) => [book.market, book]));
  const { portfolio, time } = desk;
  const bestIn = (market: Hex) => {
    const book = books.get(market);
    return {
      ...(book?.bid ? { bestBidTick: book.bid.tick } : {}),
      ...(book?.ask ? { bestAskTick: book.ask.tick } : {}),
    };
  };
  return {
    time,
    cash: portfolio.cash,
    equity: portfolio.equity,
    ...floating,
    markets: market.open.map((record) =>
      marketViewOf(record, time, {
        position: portfolio.position(record.id),
        best: bestIn(record.id),
        memory,
      }),
    ),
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

const fillLine = ({ makerBuys, assets, market }: Fill) =>
  `  ${makerBuys ? 'lent' : 'resold'} ${assets.toFixed(2)} USDC in ${market.slice(0, 10)}`;

/** The first round of a new desk, or what the last one left. */
const startOf = (saved: Saved | undefined, now: number, capital: number) => ({
  started: saved?.started ?? now,
  capital: saved?.capital ?? capital,
  benchmark: saved?.benchmark ?? capital,
  finds: saved?.finds ?? [],
  publications: saved?.desk.publications ?? 0,
});

/** One decision: bring the desk up to date with real takes, then requote against real books. */
const playRound = async (saved: Saved | undefined, options: PaperOptions): Promise<Saved> => {
  const now = Math.floor(Date.now() / 1000) - SETTLE_SECONDS;
  const { config, rules, directory } = options;
  const start = startOf(saved, now, rules.capital);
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
  const memory = new FlowMemory(saved?.flow);
  const from = saved?.flow ? desk.time : now - MEMORY_SECONDS;
  const before = desk.portfolio.fills.length;
  const takes = now > from ? await readTakes([...known.values()], from, now) : [];
  for (const take of takes) {
    if (take.t >= desk.time) desk.offer(take);
    memory.observe(take, known.get(take.market)!.maturity - take.t);
  }
  const elapsed = now - desk.time;
  desk.settle(now, floating.floatingRate);
  desk.decide(viewOf(desk, { open, books, memory }, floating));
  const growth = (1 + floating.floatingRate) ** (elapsed / 31_536_000);
  const benchmark = start.benchmark * growth;
  const isNew = desk.publications !== start.publications;
  const published = isNew ? { published: desk.resting } : {};
  const found = books.flatMap((book) =>
    findOpportunities(book, now, {
      capital: rules.capital,
      gas: rules.gas,
      fair: (seconds) => fairRate(floating, config, seconds),
    }),
  );
  const finds = rememberFinds(start.finds, found, now);
  await appendJournal(directory, now, { floating, books, takes, found, ...published });
  for (const fill of desk.portfolio.fills.slice(before)) options.log(fillLine(fill));
  options.log(summary(desk, benchmark));
  const held = desk.portfolio.positions;
  const markets = [...known.values()].filter(
    (market) => market.maturity > now || held.has(market.id),
  );
  const { started, capital } = start;
  return {
    started,
    capital,
    benchmark,
    desk: desk.snapshot(),
    flow: memory.snapshot(),
    finds,
    markets,
  };
};

/**
 * Trades on paper against the live venue: real books, real takes, simulated fills by the same
 * rules as the backtest. It holds no key and sends nothing.
 */
export const paperTrade = async (options: PaperOptions) => {
  await mkdir(options.directory, { recursive: true });
  let saved = await loadState(options.directory);
  for (let round = 1; options.rounds === undefined || round <= options.rounds; round += 1) {
    if (round > 1) await sleep(options.interval * 1000);
    try {
      saved = await playRound(saved, options);
      await saveState(options.directory, saved);
    } catch (error) {
      if (!(error instanceof DeskApiError)) throw error;
      options.log(`skipped a round: ${error.message}`);
    }
  }
};
