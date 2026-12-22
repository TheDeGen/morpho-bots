import type { Hex } from 'viem';

import type { PublicTake } from './types';

import { rateAt } from './rates';

const DAY = 86_400;
/** Days after which a past take counts half as much. */
const HALF_LIFE_DAYS = 3;
const DECAY = Math.LN2 / (HALF_LIFE_DAYS * DAY);

/** Recent takes on one side of one Market. */
export type Flow = {
  /** Recent pace, in USDC a day. */
  perDay: number;
  /** Average rate taken, weighted by size. */
  rate: number;
};

/** Decayed sums at `t`, as plain data to save between runs. */
type FlowSums = { t: number; dollars: number; dollarRate: number };

export type FlowState = readonly (readonly [string, FlowSums])[];

const keyOf = (market: Hex, makerBuys: boolean) => `${market}:${makerBuys ? 'buy' : 'sell'}`;

/** What takers did lately in each Market, forgetting it by half every few days. */
export class FlowMemory {
  readonly #sums: Map<string, FlowSums>;

  constructor(state: FlowState = []) {
    this.#sums = new Map(state);
  }

  snapshot(): FlowState {
    return [...this.#sums];
  }

  /** Remembers a take, `secondsToMaturity` before its Market matures. */
  observe(take: PublicTake, secondsToMaturity: number) {
    if (secondsToMaturity <= 0) return;
    const key = keyOf(take.market, take.makerBuys);
    const past = this.#sums.get(key) ?? { t: take.t, dollars: 0, dollarRate: 0 };
    const kept = Math.exp(-DECAY * (take.t - past.t));
    const dollars = take.units * take.price;
    this.#sums.set(key, {
      t: take.t,
      dollars: past.dollars * kept + dollars,
      dollarRate: past.dollarRate * kept + dollars * rateAt(take.price, secondsToMaturity),
    });
  }

  /** The recent flow at `time`, absent where nothing was ever taken. */
  at(market: Hex, makerBuys: boolean, time: number): Flow | undefined {
    const sums = this.#sums.get(keyOf(market, makerBuys));
    if (!sums) return undefined;
    const dollars = sums.dollars * Math.exp(-DECAY * (time - sums.t));
    return { perDay: dollars * DECAY * DAY, rate: sums.dollarRate / sums.dollars };
  }
}
