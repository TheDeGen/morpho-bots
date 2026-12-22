import { getAddress, pad } from 'viem';
import { describe, expect, it } from 'vitest';

import { inferFunding } from '../../src/backtest/funding';
import { withEnds } from '../../src/backtest/offers';
import { priceAt } from '../../src/domain/rates';
import { DAY, groupId, marketRecord, offerRecord, RIVAL, T0, tradeRecord } from '../fixtures';

const BROKE = getAddress(pad('0xc3', { size: 20 }));
const brokeOffer = offerRecord({ maker: BROKE, group: groupId(2), rate: 0.02 });
const taken = tradeRecord({ assets: 1_000 * priceAt(0.08, 60 * DAY - 3_600) });

const infer = (trades: ReturnType<typeof tradeRecord>[], offers = [offerRecord(), brokeOffer]) =>
  inferFunding({ markets: [marketRecord()], trades }, withEnds({ offers, trades }, 60));

describe('inferFunding', () => {
  it('finds a maker unfunded when a taker accepted a worse price', () => {
    const isFunded = infer([taken]);
    expect(isFunded(BROKE, true, T0)).toBe(false);
    expect(isFunded(RIVAL, true, T0)).toBe(true);
  });

  it('finds it funded again before its own next take', () => {
    const own = tradeRecord({
      t: T0 + DAY,
      maker: BROKE,
      group: groupId(2),
      tx: groupId(98),
      assets: 1_000 * priceAt(0.02, 59 * DAY),
    });
    const isFunded = infer([taken, own]);
    expect(isFunded(BROKE, true, T0 + 1)).toBe(false);
    expect(isFunded(BROKE, true, T0 + DAY / 2)).toBe(true);
  });

  it('keeps a maker that the same transaction also took', () => {
    const partial = { ...taken, maker: BROKE, group: groupId(2), units: 10, assets: 9.9 };
    expect(infer([partial, taken])(BROKE, true, T0)).toBe(true);
  });

  it('draws nothing from a take whose offer was not public', () => {
    expect(infer([{ ...taken, group: groupId(7) }])(BROKE, true, T0)).toBe(true);
  });
});
