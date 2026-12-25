import type { DeskQuote, DeskView, LoanMarket, PublicTake, Strategy } from '@repo/fixed-income';
import type { Hex } from 'viem';

import { clampTick, rateTick, tickPrice } from '@repo/fixed-income';

import type { PortfolioState } from './portfolio';

import { Portfolio } from './portfolio';

/** The chance that a beaten rival answers, and the seconds within which half of the answers come. */
export type RivalResponse = { chance: number; medianDelay: number };

/** How a simulated desk interacts with real flow. */
export type DeskRules = {
  capital: number;
  /** Seconds from a decision until takers can see and take the new offers. */
  latency: number;
  /** Share of each take that a better price wins, by the side the desk is on. */
  capture: { buy: number; sell: number };
  /** How rivals answer once the desk has the best price, by the side it is on. */
  response: { buy: RivalResponse; sell: RivalResponse };
  /** Cost of one publication, with the cancellation it implies, in USDC. */
  gas: number;
  /** Seconds that prices stand before the desk works out new ones. */
  requoteInterval: number;
  /**
   * An offer with less than this share left of what the desk would now offer is refilled at its
   * standing price; 0 never is.
   */
  refillShare: number;
  /** Shortest time between two publications, in seconds. Each costs gas. */
  refillInterval: number;
  /** Seconds after maturity until lenders can redeem at par. */
  redemptionDelay: number;
  /** Seconds after a fill in which rivals are assumed to have beaten the desk in that Market. */
  rivalReaction: number;
  /** Ticks by which rivals are assumed to answer, so the desk must beat a taken price by more. */
  rivalTicks: number;
};

/** An offer with the interval takers can reach it in; no `until` means it still rests. */
type LiveQuote = DeskQuote & {
  from: number;
  until?: number;
  /** When the desk first quoted about this rate here, which is when rivals could first answer. */
  since?: number;
};

type Contest = { taken: number; won: number };

/** A simulated desk as plain data, to save between runs. */
export type DeskState = {
  time: number;
  publications: number;
  /** When the desk last published, absent before its first time. */
  published?: number;
  /** When its prices were last worked out, absent in a state saved before it refilled offers. */
  priced?: number;
  /** The standing rate of each Market side, until then. */
  rates?: readonly (readonly [string, number])[];
  portfolio: PortfolioState;
  /** When each Market side stops counting as lost to rivals. */
  beaten: readonly (readonly [string, number])[];
  live: readonly LiveQuote[];
  /** Dollars taken where the desk had an offer, and its part, absent in an older state. */
  contest?: Contest;
};

/** Size drift, as a share, that isn't worth paying to republish. */
const SIZE_TOLERANCE = 0.2;
/** Rate drift, as a share, that isn't worth it either: under a third of a price tick. */
const RATE_TOLERANCE = 0.006;

/** Smallest loan worth paying gas to redeem early, in USDC. */
const MINIMUM_REDEMPTION = 10;

/** Prices closer than this are equal: takes round assets to whole USDC units. */
const SAME = 1e-7;

const sideOf = ({ market, makerBuys }: Pick<DeskQuote, 'market' | 'makerBuys'>) =>
  `${market}:${makerBuys}`;

const isSameRate = (item: DeskQuote, quote: DeskQuote) =>
  item.market === quote.market &&
  item.makerBuys === quote.makerBuys &&
  Math.abs(item.rate - quote.rate) <= quote.rate * RATE_TOLERANCE;

/** Share of takes still won after `seconds` at the best price, as rivals come to answer it. */
const unanswered = ({ chance, medianDelay }: RivalResponse, seconds: number) =>
  medianDelay === 0 ? 1 - chance : 1 - chance * (1 - 0.5 ** (Math.max(0, seconds) / medianDelay));

const unchanged = (live: readonly LiveQuote[], wanted: readonly DeskQuote[]) =>
  live.length === wanted.length &&
  wanted.every((quote) =>
    live.some(
      (item) =>
        isSameRate(item, quote) &&
        Math.abs(item.units - quote.units) <= quote.units * SIZE_TOLERANCE,
    ),
  );

const reachable = (quote: LiveQuote, time: number) =>
  quote.until === undefined || quote.until > time;

/** A desk without a wallet: resting quotes, a portfolio, and the rules by which quotes would fill. */
export class SimulatedDesk {
  readonly portfolio: Portfolio;
  publications: number;
  readonly #strategy: Strategy;
  readonly #rules: DeskRules;
  readonly #markets: ReadonlyMap<Hex, LoanMarket>;
  readonly #beaten: Map<string, number>;
  readonly #contest: Contest;
  #live: LiveQuote[] = [];
  #time: number;
  #published: number | undefined;
  #priced: number | undefined;
  #rates: Map<string, number>;

  constructor(
    strategy: Strategy,
    rules: DeskRules,
    context: { start: number; markets: readonly LoanMarket[]; state?: DeskState },
  ) {
    const { state } = context;
    this.portfolio = state ? Portfolio.restore(state.portfolio) : new Portfolio(rules.capital);
    if (state) this.#live = state.live.map((quote) => ({ ...quote }));
    this.publications = state?.publications ?? 0;
    this.#published = state?.published;
    this.#priced = state?.priced;
    this.#rates = new Map(state?.rates);
    this.#contest = { taken: 0, won: 0, ...state?.contest };
    this.#beaten = new Map(state?.beaten);
    this.#strategy = strategy;
    this.#rules = rules;
    this.#markets = new Map(context.markets.map((market) => [market.id, market]));
    this.#time = state?.time ?? context.start;
  }

  get time() {
    return this.#time;
  }

  snapshot(): DeskState {
    const portfolio = this.portfolio.snapshot();
    return {
      time: this.#time,
      publications: this.publications,
      ...(this.#published === undefined ? {} : { published: this.#published }),
      ...(this.#priced === undefined ? {} : { priced: this.#priced }),
      rates: [...this.#rates],
      portfolio,
      beaten: [...this.#beaten].filter(([, until]) => until > this.#time),
      live: this.#live,
      contest: this.#contest,
    };
  }

  /** Offers takers can reach now or will once published. */
  get resting() {
    return this.#live.filter((quote) => quote.until === undefined);
  }

  /** Moves the clock to `time`: cash earns `floatingRate`, loans accrete, matured loans redeem. */
  settle(time: number, floatingRate: number) {
    const seconds = time - this.#time;
    this.portfolio.accrue(floatingRate, seconds);
    for (const id of this.portfolio.positions.keys()) {
      const { maturity } = this.#markets.get(id)!;
      this.portfolio.accrete(id, seconds, maturity - this.#time);
      if (maturity + this.#rules.redemptionDelay <= time) this.portfolio.redeem(id, time);
    }
    this.#time = time;
  }

  /** Redeems loans at par as far as repaid cash allows, and returns what it withdrew. */
  redeemEarly(redeemable: (market: Hex) => number) {
    const withdrawn: { market: Hex; units: number }[] = [];
    for (const [market, { units: held }] of this.portfolio.positions) {
      const units = Math.min(held, redeemable(market));
      if (units >= MINIMUM_REDEMPTION) withdrawn.push({ market, units });
    }
    for (const { market, units } of withdrawn) {
      this.portfolio.redeemEarly(market, this.#time, units);
      this.portfolio.spendGas(this.#rules.gas);
    }
    return withdrawn;
  }

  /**
   * Publishes the strategy's quotes once prices are due, and in between refills what ran out at the
   * standing ones, unless too little changed or the last publication is too new.
   */
  decide(view: DeskView) {
    const { time } = view;
    const { requoteInterval, refillInterval } = this.#rules;
    if (this.#published !== undefined && time < this.#published + refillInterval) return;
    const isDue = this.#priced === undefined || time >= this.#priced + requoteInterval;
    const wanted = this.#strategy(view).map((quote) =>
      isDue ? quote : { ...quote, rate: this.#rates.get(sideOf(quote)) ?? quote.rate },
    );
    if (isDue) this.#priced = time;
    const resting = this.#live.filter((quote) => reachable(quote, time));
    if (unchanged(resting, wanted) || (!isDue && !this.#ranOut(resting, wanted))) return;
    const from = time + this.#rules.latency;
    this.#live = [
      ...resting.map((quote) => ({ ...quote, until: Math.min(quote.until ?? from, from) })),
      ...wanted.map((quote) => {
        const standing = resting.find((item) => isSameRate(item, quote));
        return { ...quote, from, since: standing?.since ?? standing?.from ?? from };
      }),
    ];
    if (isDue) this.#rates = new Map();
    for (const quote of wanted) this.#rates.set(sideOf(quote), quote.rate);
    this.publications += 1;
    this.#published = time;
    this.portfolio.spendGas(this.#rules.gas);
  }

  /** Whether some offer is missing or nearly used up. */
  #ranOut(resting: readonly LiveQuote[], wanted: readonly DeskQuote[]) {
    return wanted.some(({ market, makerBuys, units }) => {
      const item = resting.find((one) => one.market === market && one.makerBuys === makerBuys);
      return (item?.units ?? 0) < this.#rules.refillShare * units;
    });
  }

  /** Fills the desk's share of a take it would have won, at the desk's own price. */
  offer(take: PublicTake) {
    const key = sideOf(take);
    const quote = this.#live.find(
      (item) =>
        item.market === take.market &&
        item.makerBuys === take.makerBuys &&
        item.from <= take.t &&
        reachable(item, take.t),
    );
    const market = this.#markets.get(take.market);
    if (!quote || !market) return;
    this.#contest.taken += take.units * take.price;
    if ((this.#beaten.get(key) ?? 0) > take.t) return;
    const tick = rateTick(quote, market.maturity - take.t, market.tickGranularity);
    const price = tickPrice(tick);
    const answer = this.#rules.rivalTicks * market.tickGranularity;
    const margin = tickPrice(clampTick(take.makerBuys ? tick - answer : tick + answer));
    if (take.makerBuys ? margin <= take.price + SAME : margin >= take.price - SAME) return;
    const affordable = take.makerBuys
      ? this.portfolio.cash / price
      : this.portfolio.position(take.market).units;
    const side = take.makerBuys ? 'buy' : 'sell';
    const age = take.t - (quote.since ?? quote.from);
    const share = this.#rules.capture[side] * unanswered(this.#rules.response[side], age);
    const units = Math.min(take.units * share, quote.units, affordable);
    if (units * price < 0.01) return;
    // The buys of one publication share a cap, so a take of one shrinks them all.
    for (const item of this.#live)
      if (item === quote || (item.makerBuys && quote.makerBuys && item.from === quote.from))
        item.units = Math.max(0, item.units - units);
    this.#contest.won += units * price;
    const fill = { t: take.t, market: take.market, units, assets: units * price };
    if (take.makerBuys) this.portfolio.buy(fill);
    else this.portfolio.sell(fill);
    this.#beaten.set(key, take.t + this.#rules.rivalReaction);
  }
}
