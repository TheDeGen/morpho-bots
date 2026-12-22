import type { CashMove, DeskView, MarketRecord, PublicTake } from '@repo/fixed-income';
import type { Address, Hex } from 'viem';

import {
  clampTick,
  fairRate,
  CONFIGS,
  FlowMemory,
  MINIMUM_LISTED,
  RepaidCash,
  marketViewOf,
  quotedTicks,
  rateAt,
  readCashMoves,
  readCredit,
  readFloating,
  readMarkets,
  readTakes,
  tickPrice,
} from '@repo/fixed-income';
import { isAddressEqual } from 'viem';

import type { LadderSideRates } from '../../domain/ladder';
import type { BootstrapRate } from '../../domain/position-bootstrap';

import { LadderAdapterError } from '../../errors';
import { readLadderBookOffers } from '../ladder/ladder-book.utils';

const HOUR = 3_600;
/** History read at the start, which is as far back as the backtested desk remembers well. */
const MEMORY_SECONDS = 7 * 24 * HOUR;
/** The API lists a take some seconds after its block. */
const SETTLE_SECONDS = 30;
/** How long past their due time rates may still be quoted while a new read keeps failing. */
const GRACE_SECONDS = HOUR;
const BPS = 10_000;
const USDC = 1e6;

type BookOffer = Readonly<{
  marketId: Hex;
  maker: Address;
  buy: boolean;
  tick: bigint;
  units: bigint;
}>;

/** The public reads that competitive pricing needs. */
export type CompetitiveReader = Readonly<{
  markets: () => Promise<readonly MarketRecord[]>;
  takes: (
    markets: readonly MarketRecord[],
    from: number,
    until: number,
  ) => Promise<readonly PublicTake[]>;
  /** Repayments into the markets and withdrawals from them. */
  cash: (
    markets: readonly MarketRecord[],
    from: number,
    until: number,
  ) => Promise<readonly CashMove[]>;
  floating: () => Promise<Pick<DeskView, 'floatingRate' | 'floatingAverage'>>;
  /** Every takeable offer of the markets. */
  book: (marketIds: readonly Hex[]) => Promise<readonly BookOffer[]>;
  /** The maker's credit in each market, in whole loan tokens. */
  credit: (maker: Address) => Promise<ReadonlyMap<Hex, number>>;
}>;

/** Rates for some markets, or a rejection once the last good ones are too old to quote. */
export type CompetitiveRates = (
  marketIds: readonly Hex[],
) => Promise<ReadonlyMap<Hex, BootstrapRate>>;

type Held = Readonly<{ at: number; rates: ReadonlyMap<Hex, BootstrapRate> }>;

/**
 * The integer rate that a ladder rounds to exactly `tick`: halfway into the tick below, since a
 * ladder takes the lowest tick priced at or above its rate on both sides.
 */
const rateToTick = (tick: number, seconds: number, spacing: number) => {
  const price = (tickPrice(tick) + tickPrice(clampTick(tick - spacing))) / 2;
  return BigInt(Math.round(rateAt(price, seconds) * BPS));
};

/** The best tick of one side among offers that aren't the maker's own or too small to matter. */
const bestRival = (offers: readonly BookOffer[], maker: Address, buy: boolean) => {
  const ticks = offers
    .filter((offer) => offer.buy === buy && !isAddressEqual(offer.maker, maker))
    .filter(({ tick, units }) => (Number(units) / USDC) * tickPrice(Number(tick)) >= MINIMUM_LISTED)
    .map((offer) => Number(offer.tick));
  if (ticks.length === 0) return undefined;
  return buy ? Math.max(...ticks) : Math.min(...ticks);
};

/** Two rates with their middle, kept at least a basis point apart so that the sides stay ordered. */
const sideRatesOf = (lend: bigint, resell: bigint): LadderSideRates => ({
  lowerRateBps: resell,
  higherRateBps: lend > resell ? lend : resell + 1n,
});

/**
 * Prices each market as the backtested desk does: lending a little under the best rival's rate and
 * reselling a little over it, within what Blue pays and recent resale demand allow.
 * @param parameters - The maker, whose own offers are left out of the book; `requoteSeconds`, how
 * long rates stand before they are read anew; the public `reader`; and `nowSeconds`.
 * @returns A reader of standing rates. Its first call waits for a full read. Later ones answer at
 * once and refresh in the background, and reject once rates are an hour overdue.
 */
export const createCompetitiveRates = (parameters: {
  maker: Address;
  requoteSeconds: number;
  reader: CompetitiveReader;
  nowSeconds?: () => number;
}): CompetitiveRates => {
  const { maker, requoteSeconds, reader } = parameters;
  const nowSeconds = parameters.nowSeconds ?? (() => Math.floor(Date.now() / 1_000));
  const memory = new FlowMemory();
  const repaid = new RepaidCash();
  let remembered: number | undefined;
  let held: Held | undefined;
  let refreshing: Promise<Held> | undefined;

  const refresh = async (marketIds: readonly Hex[]): Promise<Held> => {
    const at = nowSeconds();
    const until = at - SETTLE_SECONDS;
    const all = new Map((await reader.markets()).map((market) => [market.id, market]));
    const markets = marketIds.map((marketId) => {
      const market = all.get(marketId);
      if (!market) throw new LadderAdapterError('market-configuration-missing');
      return market;
    });
    const [takes, moves, floating, offers, credit] = await Promise.all([
      reader.takes(markets, remembered ?? until - MEMORY_SECONDS, until),
      reader.cash(markets, remembered ?? 0, until),
      reader.floating(),
      reader.book(marketIds),
      reader.credit(maker),
    ]);
    for (const take of takes) memory.observe(take, all.get(take.market)!.maturity - take.t);
    for (const move of moves) repaid.observe(move);
    remembered = until;
    const rates = new Map<Hex, BootstrapRate>();
    for (const market of markets) {
      // A matured market quotes nothing, but every configured one needs an answer.
      const seconds = Math.max(market.maturity - at, HOUR);
      const own = offers.filter((offer) => offer.marketId === market.id);
      const [bid, ask] = [bestRival(own, maker, true), bestRival(own, maker, false)];
      const units = credit.get(market.id) ?? 0;
      const view = marketViewOf({ ...market, maturity: at + seconds }, at, {
        position: { units, value: units },
        best: {
          ...(bid === undefined ? {} : { bestBidTick: bid }),
          ...(ask === undefined ? {} : { bestAskTick: ask }),
        },
        memory,
        redeemable: repaid.at(market.id),
      });
      // Pricing reads neither cash nor equity; the ladder sizes offers from the chain.
      const desk = { time: at, cash: 0, equity: 0, ...floating, markets: [view] };
      const ticks = quotedTicks(desk, view, CONFIGS.demand);
      const spacing = market.tickGranularity;
      const sideRates = sideRatesOf(
        rateToTick(ticks.lend, seconds, spacing),
        rateToTick(ticks.resell, seconds, spacing),
      );
      rates.set(market.id, {
        mode: 'variable',
        rateBps: (sideRates.lowerRateBps + sideRates.higherRateBps) / 2n,
        observationId: `competitive:${at}`,
        sideRates,
        fairRateBps: BigInt(Math.round(fairRate(floating, CONFIGS.demand, seconds) * BPS)),
      });
    }
    return { at, rates };
  };

  const startRefresh = (marketIds: readonly Hex[]) => {
    refreshing ??= refresh(marketIds)
      .then((fresh) => {
        held = fresh;
        return fresh;
      })
      .finally(() => {
        refreshing = undefined;
      });
    return refreshing;
  };

  return async (marketIds) => {
    const covers = held !== undefined && marketIds.every((marketId) => held!.rates.has(marketId));
    const age = held === undefined ? 0 : nowSeconds() - held.at;
    if (held === undefined || !covers || age > requoteSeconds + GRACE_SECONDS)
      return (await startRefresh(marketIds)).rates;
    if (age >= requoteSeconds) startRefresh(marketIds).catch(() => {});
    return held.rates;
  };
};

/**
 * The production reads: the public Morpho API, for USDC on Base.
 * @param book - The API origin and the time the book may take.
 * @returns The reader; no request is made until it is used.
 */
export const productionCompetitiveReader = (book: {
  baseUrl: string;
  timeoutMs: number;
}): CompetitiveReader => ({
  markets: readMarkets,
  takes: readTakes,
  cash: readCashMoves,
  floating: readFloating,
  book: (marketIds) => readLadderBookOffers({ ...book, marketIds }),
  credit: readCredit,
});
