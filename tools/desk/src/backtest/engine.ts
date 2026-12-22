import type { DeskRules } from '../domain/desk';
import type { Strategy } from '../domain/types';
import type { Replay } from './replay';

import { Simulation } from './simulation';

const HOUR = 3_600;

/** Assumptions about execution, each a stress knob since the record can't settle them. */
export const DEFAULT_RULES: DeskRules = {
  capital: 10_000,
  latency: 60,
  fillShare: 0.5,
  gas: 0.02,
  requoteInterval: 4 * HOUR,
  redemptionDelay: 2 * HOUR,
  rivalTicks: 0,
  rivalReaction: 0,
};

/** The same desk against rivals that answer within the hour and leave it a tenth of each take. */
export const CAUTIOUS_RULES: DeskRules = {
  ...DEFAULT_RULES,
  fillShare: 0.1,
  rivalTicks: 1,
  rivalReaction: HOUR,
};

/**
 * Backtests a strategy on a prepared replay.
 * @remarks The desk wins part of a recorded take only by quoting a strictly better price than the
 * offer that was taken. Its own offers never attract flow that the record doesn't show.
 */
export const backtest = (replay: Replay, strategy: Strategy, rules: DeskRules = DEFAULT_RULES) =>
  new Simulation(replay, strategy, rules).run(rules.capital);
