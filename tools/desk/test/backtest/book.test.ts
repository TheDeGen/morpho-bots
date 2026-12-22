import { describe, expect, it } from 'vitest';

import { HistoricalBook } from '../../src/backtest/book';
import { withEnds } from '../../src/backtest/offers';
import { rateTick } from '../../src/domain/rates';
import { dataset, DAY, groupId, MARKET, offerRecord, T0, tradeRecord } from '../fixtures';

describe('withEnds', () => {
  it('ends a cancelled offer when its maker next publishes on that side', () => {
    const offers = [
      offerRecord({ status: 'cancelled' }),
      offerRecord({ group: groupId(2), created: T0 }),
    ];
    expect(withEnds({ offers, trades: [] }, 60)[0]?.end).toBe(T0);
  });

  it('assumes a short life for a cancelled offer that nothing replaced', () => {
    const offers = [offerRecord({ status: 'cancelled' })];
    expect(withEnds({ offers, trades: [] }, 60)[0]?.end).toBe(T0 - DAY + 60);
  });

  it('ends a filled offer at its last take', () => {
    const offers = [offerRecord({ status: 'filled' })];
    expect(withEnds({ offers, trades: [tradeRecord()] }, 60)[0]?.end).toBe(T0 + 3_600);
  });
});

describe('HistoricalBook', () => {
  it('shows an offer only between its publication and its end', () => {
    const offers = [offerRecord({ created: T0, start: T0, expiry: T0 + 100 })];
    const book = new HistoricalBook(dataset({ offers }));
    book.advance(T0 - 1);
    expect(book.levels(MARKET, true)).toEqual([]);
    book.advance(T0 + 1);
    expect(book.levels(MARKET, true)).toHaveLength(1);
    book.advance(T0 + 100);
    expect(book.levels(MARKET, true)).toEqual([]);
  });

  it('reprices a rate offer as maturity nears and ranks bids highest first', () => {
    const offers = [offerRecord(), offerRecord({ group: groupId(2), rate: 0.06 })];
    const book = new HistoricalBook(dataset({ offers }));
    book.advance(T0 + 10 * DAY);
    expect(book.levels(MARKET, true).map((level) => level.tick)).toEqual(
      [0.06, 0.08].map((rate) => rateTick({ rate, makerBuys: true }, 50 * DAY, 4)),
    );
    expect(book.best(MARKET, true)).toBe(book.levels(MARKET, true)[0]?.tick);
  });

  it('hides restricted offers and groups consumed below the minimum', () => {
    const offers = [
      offerRecord({ restricted: true }),
      offerRecord({ group: groupId(2), cap: 1_000 }),
    ];
    const book = new HistoricalBook(dataset({ offers }));
    book.advance(T0);
    expect(book.levels(MARKET, true)).toHaveLength(1);
    book.consume(tradeRecord({ group: groupId(2), units: 995 }), false);
    expect(book.levels(MARKET, true)).toEqual([]);
  });
});
