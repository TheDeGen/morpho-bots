import type { Hex } from 'viem';

import type { CashMove } from './types';

export type RepaidCashState = readonly (readonly [Hex, number])[];

/** Cash waiting in each Market, for which any lender there can redeem a loan at par. */
export class RepaidCash {
  readonly #units: Map<Hex, number>;

  constructor(state: RepaidCashState = []) {
    this.#units = new Map(state);
  }

  snapshot(): RepaidCashState {
    return [...this.#units];
  }

  /** Whether the Market's history was read. */
  knows(market: Hex) {
    return this.#units.has(market);
  }

  observe({ market, units }: Pick<CashMove, 'market' | 'units'>) {
    this.#units.set(market, (this.#units.get(market) ?? 0) + units);
  }

  at(market: Hex) {
    return Math.max(0, this.#units.get(market) ?? 0);
  }
}
