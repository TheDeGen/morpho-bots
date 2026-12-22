import type { Position } from '@repo/fixed-income';
import type { Hex } from 'viem';

import { YEAR } from '@repo/fixed-income';

const FLAT: Position = { units: 0, value: 0 };

/** One entry of the desk's trade blotter. */
export type Fill = {
  t: number;
  market: Hex;
  makerBuys: boolean;
  units: number;
  assets: number;
  /** Gain against accrued value, on a resale. */
  realized: number;
};

/** A portfolio as plain data, to save between runs. */
export type PortfolioState = {
  cash: number;
  interest: number;
  carry: number;
  resaleGain: number;
  badDebt: number;
  gas: number;
  fills: readonly Fill[];
  positions: readonly (readonly [Hex, Position])[];
};

/** Cash in Blue, loans at accrued value, and where the profit came from. */
export class Portfolio {
  cash: number;
  /** Blue's yield on idle cash. */
  interest = 0;
  /** Interest accrued on loans at the rates they were bought at. */
  carry = 0;
  /** Resale proceeds above the loans' accrued value. */
  resaleGain = 0;
  badDebt = 0;
  gas = 0;
  readonly fills: Fill[] = [];
  readonly #positions = new Map<Hex, Position>();

  constructor(cash: number) {
    this.cash = cash;
  }

  static restore(state: PortfolioState) {
    const portfolio = new Portfolio(state.cash);
    const { interest, carry, resaleGain, badDebt, gas } = state;
    Object.assign(portfolio, { interest, carry, resaleGain, badDebt, gas });
    portfolio.fills.push(...state.fills);
    for (const [market, position] of state.positions) portfolio.#positions.set(market, position);
    return portfolio;
  }

  snapshot(): PortfolioState {
    const { cash, interest, carry, resaleGain, badDebt, gas } = this;
    const [fills, positions] = [[...this.fills], [...this.#positions]];
    return { cash, interest, carry, resaleGain, badDebt, gas, fills, positions };
  }

  position(market: Hex) {
    return this.#positions.get(market) ?? FLAT;
  }

  get positions(): ReadonlyMap<Hex, Position> {
    return this.#positions;
  }

  /** Earns Blue's yield on idle cash for `seconds`. */
  accrue(supplyApy: number, seconds: number) {
    const earned = this.cash * ((1 + supplyApy) ** (seconds / YEAR) - 1);
    this.cash += earned;
    this.interest += earned;
  }

  /** Loans and cash at accrued value. */
  get equity() {
    return this.cash + this.lent;
  }

  get lent() {
    let total = 0;
    for (const held of this.#positions.values()) total += held.value;
    return total;
  }

  /** Moves a loan's value toward par by `seconds` of the `remaining` time to maturity. */
  accrete(market: Hex, seconds: number, remaining: number) {
    const held = this.position(market);
    if (held.units === 0 || remaining <= 0) return;
    const earned = (held.units - held.value) * Math.min(1, seconds / remaining);
    this.#positions.set(market, { units: held.units, value: held.value + earned });
    this.carry += earned;
  }

  buy(fill: Omit<Fill, 'makerBuys' | 'realized'>) {
    const held = this.position(fill.market);
    this.#positions.set(fill.market, {
      units: held.units + fill.units,
      value: held.value + fill.assets,
    });
    this.cash -= fill.assets;
    this.fills.push({ ...fill, makerBuys: true, realized: 0 });
  }

  sell(fill: Omit<Fill, 'makerBuys' | 'realized'>) {
    const realized = this.#reduce(fill);
    this.resaleGain += realized;
    this.fills.push({ ...fill, makerBuys: false, realized });
  }

  /** Repays a matured position at par. */
  redeem(market: Hex, t: number) {
    const { units } = this.position(market);
    if (units === 0) return;
    this.#reduce({ t, market, units, assets: units });
  }

  /** Writes a market's credit down by the share of its units a liquidation left unpaid. */
  slash(market: Hex, share: number) {
    const held = this.position(market);
    const lost = held.units * share;
    const written = held.value * share;
    this.#positions.set(market, { units: held.units - lost, value: held.value - written });
    this.badDebt += written;
  }

  spendGas(amount: number) {
    this.cash -= amount;
    this.gas += amount;
  }

  #reduce(fill: { t: number; market: Hex; units: number; assets: number }) {
    const held = this.position(fill.market);
    const value = held.units === 0 ? 0 : (held.value * fill.units) / held.units;
    const units = held.units - fill.units;
    if (units < 1e-9) this.#positions.delete(fill.market);
    else this.#positions.set(fill.market, { units, value: held.value - value });
    this.cash += fill.assets;
    return fill.assets - value;
  }
}
