import type { Strategy } from '@repo/fixed-income';

import type { DeskRules } from '../domain/desk';
import type { Replay } from './replay';

import { Simulation } from './simulation';

const HOUR = 3_600;

const NO_ANSWER = { chance: 0, medianDelay: HOUR };

const PASSIVE: DeskRules = {
  capital: 10_000,
  latency: 60,
  capture: { buy: 0.95, sell: 0.99 },
  response: { buy: NO_ANSWER, sell: NO_ANSWER },
  gas: 0.02,
  requoteInterval: 4 * HOUR,
  refillShare: 0.25,
  refillInterval: HOUR / 12,
  redemptionDelay: 2 * HOUR,
  rivalTicks: 0,
  rivalReaction: 0,
};

/**
 * How rivals might treat the desk, from the kindest case to the harshest. `measured` holds what
 * `calibrate.ts` found from July to December 2026 for undercuts of 500 USDC or more. `active` gives
 * every rival the habits of the most reactive one. `cautious` is harsher than anything observed, for
 * the chance that a desk which keeps winning provokes more than a passing one did.
 */
export const RIVALS = {
  passive: PASSIVE,
  measured: {
    ...PASSIVE,
    response: {
      buy: { chance: 0.05, medianDelay: HOUR },
      sell: { chance: 0.15, medianDelay: 0.6 * HOUR },
    },
  },
  active: {
    ...PASSIVE,
    capture: { buy: 0.85, sell: 0.9 },
    response: {
      buy: { chance: 0.4, medianDelay: 0.25 * HOUR },
      sell: { chance: 0.4, medianDelay: 0.25 * HOUR },
    },
  },
  cautious: {
    ...PASSIVE,
    capture: { buy: 0.1, sell: 0.1 },
    rivalTicks: 1,
    rivalReaction: HOUR,
  },
} satisfies Record<string, DeskRules>;

/**
 * Backtests a strategy on a prepared replay.
 * @remarks The desk wins part of a recorded take only by quoting a strictly better price than the
 * offer that was taken. Its own offers never attract flow that the record doesn't show.
 */
export const backtest = (replay: Replay, strategy: Strategy, rules: DeskRules = RIVALS.measured) =>
  new Simulation(replay, strategy, rules).run(rules.capital);
