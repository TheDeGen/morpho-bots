import type { Strategy } from '@repo/fixed-income';

import type { DeskRules } from '../domain/desk';
import type { Replay } from './replay';

import { backtest } from './engine';
import { windowOf } from './replay';

const DAY = 86_400;
const YEAR = 365 * DAY;

type Variant = { name: string; strategy: Strategy };

type Fold = { start: number; end: number; training: { start: number; end: number } };

/** Consecutive test periods, each after a training period that ends where it starts. */
export const foldsOf = (
  replay: Pick<Replay, 'start' | 'end'>,
  days: { training: number; test: number },
): Fold[] => {
  const folds: Fold[] = [];
  const [training, test] = [days.training * DAY, days.test * DAY];
  for (let start = replay.start + training; start + test <= replay.end; start += test)
    folds.push({ start, end: start + test, training: { start: start - training, end: start } });
  return folds;
};

/** Yearly return above what Blue paid over the same period. */
const excessOver = (replay: Replay, strategy: Strategy, rules: DeskRules) => {
  const { equity, benchmark } = backtest(replay, strategy, rules);
  return (((equity - benchmark) / rules.capital) * YEAR) / (replay.end - replay.start);
};

type FoldResult = {
  start: number;
  /** Each variant's yearly return above Blue in the test period, in the order given. */
  excess: readonly number[];
  /** The variant that did best in training, which is the one a desk would have run. */
  chosen: number;
};

/**
 * Tests variants on periods they weren't chosen on.
 * @remarks Every fold starts in cash, so a short one understates a strategy that takes days to fill.
 */
export const walkForward = (
  replay: Replay,
  variants: readonly Variant[],
  options: { rules: DeskRules; training: number; test: number },
): FoldResult[] => {
  const { rules } = options;
  return foldsOf(replay, options).map(({ start, end, training }) => {
    const seen = windowOf(replay, training);
    const unseen = windowOf(replay, { start, end });
    const scores = variants.map(({ strategy }) => excessOver(seen, strategy, rules));
    return {
      start,
      excess: variants.map(({ strategy }) => excessOver(unseen, strategy, rules)),
      chosen: scores.indexOf(Math.max(...scores)),
    };
  });
};

/** The middle and the worst of some folds, which a change must improve and must not worsen. */
export const middleAndWorst = (values: readonly number[]) => {
  const sorted = values.toSorted((left, right) => left - right);
  const half = Math.floor(sorted.length / 2);
  const middle = sorted.length % 2 === 1 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2;
  return { middle, worst: sorted[0]! };
};
