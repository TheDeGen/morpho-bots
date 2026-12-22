import { describe, expect, it } from 'vitest';

import type { ScannedBook } from '../../src/scan/opportunities';

import { makerTick, priceAt, tickPrice } from '../../src/domain/rates';
import { findOpportunities } from '../../src/scan/opportunities';
import { DAY, MARKET, T0 } from '../fixtures';

const SECONDS = 73 * DAY;
const tickAt = (rate: number) => makerTick(priceAt(rate, SECONDS), true, 4);
const book = (levels: Omit<ScannedBook, 'market' | 'maturity'>): ScannedBook => ({
  market: MARKET,
  maturity: T0 + SECONDS,
  ...levels,
});
const limits = { capital: 1_000, gas: 0.05, fair: () => 0.05 };
const find = (levels: Omit<ScannedBook, 'market' | 'maturity'>, overrides = {}) =>
  findOpportunities(book(levels), T0, { ...limits, ...overrides });

describe('findOpportunities', () => {
  it('values a crossed book at its smaller side, after gas', () => {
    const [bid, ask] = [tickAt(0.04), tickAt(0.06)];
    const levels = { bid: { tick: bid, units: 100 }, ask: { tick: ask, units: 900 } };
    const [crossed] = findOpportunities(book(levels), T0, { capital: 1_000, gas: 0.05 });
    expect(crossed).toMatchObject({ kind: 'crossed', dollars: 100 * tickPrice(ask) });
    expect(crossed!.gain).toBeCloseTo(100 * (tickPrice(bid) - tickPrice(ask)) - 0.05, 9);
  });

  it('values a cheap loan over fair to maturity, up to the capital', () => {
    const [cheap] = find({ ask: { tick: tickAt(0.1), units: 50_000 } });
    expect(cheap).toMatchObject({ kind: 'cheap-loan', dollars: 1_000 });
    expect(cheap!.gain).toBeCloseTo(((cheap!.rate - 0.05) * 1_000 * 73) / 365 - 0.05, 9);
  });

  it('values a bid that pays more than a loan is worth', () => {
    const [rich] = find({ bid: { tick: tickAt(0.02), units: 500 } });
    expect(rich).toMatchObject({ kind: 'rich-bid' });
    expect(rich!.gain).toBeGreaterThan(0);
  });

  it('finds nothing in a normal book, below gas, without a view, or after maturity', () => {
    const normal = {
      bid: { tick: tickAt(0.07), units: 500 },
      ask: { tick: tickAt(0.03), units: 500 },
    };
    expect(find(normal)).toEqual([]);
    const cheap = { ask: { tick: tickAt(0.1), units: 500 } };
    expect(find(cheap, { gas: 50 })).toEqual([]);
    expect(findOpportunities(book(cheap), T0, { capital: 1_000, gas: 0 })).toEqual([]);
    expect(findOpportunities(book(cheap), T0 + SECONDS, limits)).toEqual([]);
  });
});
