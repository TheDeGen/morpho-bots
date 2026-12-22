import type { DeskView, MarketRecord, Strategy } from '@repo/fixed-income';
import type { Hex } from 'viem';

import { FlowMemory, RepaidCash, marketViewOf, priceAt, tickPrice } from '@repo/fixed-income';

import type { DeskRules } from '../domain/desk';
import type { Portfolio } from '../domain/portfolio';
import type { Replay } from './replay';

import { SimulatedDesk } from '../domain/desk';
import { blueBenchmark, floatingAt } from './floating';

const HOUR = 3_600;
/** Rate at which a loan nobody bids for is valued when the desk must leave at once. */
const FIRE_SALE_RATE = 0.1;

export type BacktestResult = {
  portfolio: Portfolio;
  /** Final equity with open loans at cost plus accrued interest. */
  equity: number;
  /** Final equity with open loans sold at the best public bid of the last moment. */
  liquidation: number;
  /** What the same capital earned resting in Blue. */
  benchmark: number;
  curve: readonly { t: number; equity: number; lent: number }[];
  publications: number;
};

/** One pass of one desk over a replay, showing it at each moment only what was public then. */
export class Simulation {
  readonly #replay: Replay;
  readonly #desk: SimulatedDesk;
  readonly #markets: ReadonlyMap<Hex, MarketRecord>;
  readonly #memory = new FlowMemory();
  /** Repaid cash as recorded, less what the desk withdrew, which later lenders then lack. */
  readonly #cash = new RepaidCash();
  #nextTake = 0;
  #nextMove = 0;

  constructor(replay: Replay, strategy: Strategy, rules: DeskRules) {
    const { start, markets } = replay;
    this.#replay = replay;
    this.#markets = new Map(markets.map((market) => [market.id, market]));
    this.#desk = new SimulatedDesk(strategy, rules, { start, markets });
  }

  run(capital: number): BacktestResult {
    const { start, end, interval, blue } = this.#replay;
    const { portfolio } = this.#desk;
    const curve: { t: number; equity: number; lent: number }[] = [];
    let day = start;
    for (let time = start; time < end; time += interval) {
      this.#play(time);
      this.#settle(time);
      this.#redeem(time);
      this.#desk.decide(this.#view(time));
      if (time < day) continue;
      curve.push({ t: time, equity: portfolio.equity, lent: portfolio.lent });
      day += 24 * HOUR;
    }
    this.#play(end);
    this.#settle(end);
    return {
      portfolio,
      equity: portfolio.equity,
      liquidation: this.#liquidation(end),
      benchmark: blueBenchmark(blue, { capital, start, end }),
      curve,
      publications: this.#desk.publications,
    };
  }

  #play(until: number) {
    const { flow } = this.#replay;
    for (; this.#nextTake < flow.length && flow[this.#nextTake]!.t < until; this.#nextTake += 1) {
      const take = flow[this.#nextTake]!;
      this.#desk.offer(take);
      this.#memory.observe(take, this.#markets.get(take.market)!.maturity - take.t);
    }
  }

  #redeem(time: number) {
    const { cash } = this.#replay;
    for (; this.#nextMove < cash.length && cash[this.#nextMove]!.t < time; this.#nextMove += 1)
      this.#cash.observe(cash[this.#nextMove]!);
    for (const { market, units } of this.#desk.redeemEarly((id) => this.#cash.at(id)))
      this.#cash.observe({ market, units: -units });
  }

  #settle(time: number) {
    const from = this.#desk.time;
    this.#desk.settle(time, floatingAt(this.#replay.blue, from, 1).latest);
    for (const loss of this.#replay.badDebt) {
      const market = this.#markets.get(loss.market);
      if (market && loss.t > from && loss.t <= time)
        this.#desk.portfolio.slash(market.id, loss.units / (market.totalUnits + loss.units));
    }
  }

  #view(time: number): DeskView {
    const { portfolio } = this.#desk;
    const floating = floatingAt(this.#replay.blue, time, 30);
    return {
      time,
      cash: portfolio.cash,
      equity: portfolio.equity,
      floatingRate: floating.latest,
      floatingAverage: floating.average,
      markets: this.#replay.markets
        .filter((market) => market.maturity > time)
        .map((market) =>
          marketViewOf(market, time, {
            position: portfolio.position(market.id),
            best: this.#replay.best(market.id, time),
            memory: this.#memory,
            redeemable: this.#cash.at(market.id),
          }),
        ),
    };
  }

  #liquidation(time: number) {
    let total = this.#desk.portfolio.cash;
    for (const [id, held] of this.#desk.portfolio.positions) {
      const seconds = Math.max(0, this.#markets.get(id)!.maturity - time);
      const { bestBidTick } = this.#replay.best(id, time);
      const fireSale = priceAt(FIRE_SALE_RATE, seconds);
      total += held.units * (bestBidTick === undefined ? fireSale : tickPrice(bestBidTick));
    }
    return total;
  }
}
