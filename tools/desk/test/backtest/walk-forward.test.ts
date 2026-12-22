import { describe, expect, it } from 'vitest';

import type { DeskView, Strategy } from '../../src/domain/types';

import { RIVALS } from '../../src/backtest/engine';
import { prepareReplay, windowOf } from '../../src/backtest/replay';
import { foldsOf, middleAndWorst, walkForward } from '../../src/backtest/walk-forward';
import { rateTick, tickPrice } from '../../src/domain/rates';
import {
  dataset,
  DAY,
  MARKET,
  marketRecord,
  offerRecord,
  PERIOD,
  T0,
  tradeRecord,
} from '../fixtures';

const days = { training: 4, test: 2 };
const taken = (day: number) => {
  const t = T0 + day * DAY;
  const seconds = T0 + 60 * DAY - t;
  const price = tickPrice(rateTick({ rate: 0.08, makerBuys: true }, seconds, 4));
  return tradeRecord({ t, assets: 1_000 * price });
};
const replay = prepareReplay(
  dataset({ offers: [offerRecord()], trades: [1, 5, 7, 9].map((day) => taken(day)) }),
  PERIOD,
);

const lend: Strategy = () => [{ market: MARKET, makerBuys: true, rate: 0.07, units: 1_000 }];

describe('foldsOf', () => {
  it('tests each period once, right after its training', () => {
    const folds = foldsOf({ start: T0, end: T0 + 10 * DAY }, days);
    expect(folds.map((fold) => (fold.start - T0) / DAY)).toEqual([4, 6, 8]);
    for (const fold of folds) {
      expect(fold.training).toEqual({ start: fold.start - 4 * DAY, end: fold.start });
      expect(fold.end - fold.start).toBe(2 * DAY);
    }
  });
});

describe('windowOf', () => {
  it('keeps the flow of its period and the book of the whole', () => {
    const window = windowOf(replay, { start: T0 + 4 * DAY, end: T0 + 8 * DAY });
    expect(window.flow.map((take) => (take.t - T0) / DAY)).toEqual([5, 7]);
    expect(window.best(MARKET, T0 + 6 * DAY)).toEqual(replay.best(MARKET, T0 + 6 * DAY));
  });

  it('drops a Market that matured before it', () => {
    const markets = [marketRecord({ maturity: T0 + 2 * DAY })];
    const short = prepareReplay(
      dataset({ markets, offers: [offerRecord()], trades: [tradeRecord({ assets: 999 })] }),
      PERIOD,
    );
    expect(short.markets).toHaveLength(1);
    expect(windowOf(short, { start: T0 + 3 * DAY, end: T0 + 4 * DAY }).markets).toEqual([]);
  });
});

describe('walkForward', () => {
  it('chooses on training data alone and scores against Blue', () => {
    const variants = [
      { name: 'idle', strategy: () => [] },
      { name: 'lend', strategy: lend },
    ];
    const folds = walkForward(replay, variants, { rules: RIVALS.passive, ...days });
    expect(folds.map((fold) => fold.chosen)).toEqual([1, 1, 1]);
    for (const { excess } of folds) {
      expect(excess[0]).toBeCloseTo(0, 9);
      expect(excess[1]).toBeGreaterThan(0);
    }
  });

  it('never shows a strategy a time outside its period', () => {
    const times: number[] = [];
    const watch = (view: DeskView) => {
      times.push(view.time);
      return [];
    };
    const variants = [{ name: 'watch', strategy: watch }];
    walkForward(replay, variants, { rules: RIVALS.passive, ...days });
    expect(Math.min(...times)).toBeGreaterThanOrEqual(PERIOD.start);
    expect(Math.max(...times)).toBeLessThan(PERIOD.end);
  });
});

it('finds the middle and the worst', () => {
  expect(middleAndWorst([3, 1, 2])).toEqual({ middle: 2, worst: 1 });
  expect(middleAndWorst([4, 1, 2, 3])).toEqual({ middle: 2.5, worst: 1 });
});
