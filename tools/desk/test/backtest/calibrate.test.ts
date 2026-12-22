import { getAddress, pad } from 'viem';
import { describe, expect, it } from 'vitest';

import type { OfferRecord } from '../../src/data/types';

import { measureCapture, measureResponse } from '../../src/backtest/calibrate';
import { priceAt } from '../../src/domain/rates';
import { dataset, DAY, groupId, offerRecord, RIVAL, T0, tradeRecord } from '../fixtures';

const HOUR = 3_600;
const BETTER = getAddress(pad('0xd4', { size: 20 }));

const take = (t: number, maker: typeof RIVAL) => {
  const isBetter = maker === BETTER;
  const rate = isBetter ? 0.06 : 0.08;
  const assets = 1_000 * priceAt(rate, T0 + 60 * DAY - t);
  const [group, tx] = [groupId(isBetter ? 2 : 1), groupId(t)];
  return tradeRecord({ t, maker, group, tx, assets });
};

describe('measureCapture', () => {
  const offers = [offerRecord(), offerRecord({ maker: BETTER, group: groupId(2), rate: 0.06 })];

  it('counts a take as missed only by a better maker that filled just before and after', () => {
    const trades = [
      take(T0 + HOUR, BETTER),
      take(T0 + 1.5 * HOUR, RIVAL),
      take(T0 + 2 * HOUR, BETTER),
      take(T0 + 9 * HOUR, RIVAL),
    ];
    const { buy, sell, makers } = measureCapture(dataset({ offers, trades }));
    expect(buy.missed).toBeCloseTo(trades[1]!.assets, 6);
    expect(buy.won).toBeCloseTo(trades[0]!.assets + trades[2]!.assets + trades[3]!.assets, 6);
    expect(sell).toEqual({ won: 0, missed: 0 });
    expect(makers.get(`${BETTER}:buy`)?.missed).toBeCloseTo(trades[1]!.assets, 6);
  });
});

describe('measureResponse', () => {
  const beaten = offerRecord({ maker: BETTER, group: groupId(2), rate: 0.075, created: T0 });
  const answer = (overrides: Partial<OfferRecord>) =>
    offerRecord({ group: groupId(3), rate: 0.074, created: T0 + 600, ...overrides });
  const measure = (offers: OfferRecord[], minimumSize = 0) =>
    measureResponse(dataset({ offers }), { makerBuys: true, minimumSize }).get(RIVAL);

  it('counts an answer by the beaten maker and how long it took', () => {
    expect(measure([offerRecord(), beaten, answer({})])).toMatchObject({
      beaten: 1,
      answered: 1,
      controls: 1,
      movedAnyway: 0,
      medianDelay: 600,
    });
  });

  it('ignores a late, worse or foreign one', () => {
    for (const overrides of [{ created: T0 + 5 * HOUR }, { rate: 0.077 }, { maker: BETTER }])
      expect(measure([offerRecord(), beaten, answer(overrides)])).toMatchObject({ answered: 0 });
  });

  it('reads a move from before the undercut as one that would have come anyway', () => {
    const drift = offerRecord({ group: groupId(4), rate: 0.0745, created: T0 - 2 * HOUR });
    const undercut = { ...beaten, rate: 0.07 };
    expect(measure([offerRecord(), drift, undercut])).toMatchObject({
      controls: 1,
      movedAnyway: 1,
    });
  });

  it('leaves out undercuts below the size asked for', () => {
    expect(measure([offerRecord(), { ...beaten, cap: 20 }], 500)).toBeUndefined();
  });
});
