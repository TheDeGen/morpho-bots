import type { FlowMemory } from './flow';
import type { LoanMarket, MarketView, Position } from './types';

/** Builds what a strategy sees of one Market at `time`, the same way for a backtest and live. */
export const marketViewOf = (
  market: LoanMarket,
  time: number,
  seen: {
    position: Position;
    best: { bestBidTick?: number; bestAskTick?: number };
    memory: FlowMemory;
    redeemable?: number;
  },
): MarketView => {
  const { id, maturity, tickGranularity, lenderFee } = market;
  const { position, memory, redeemable } = seen;
  const { bestBidTick, bestAskTick } = seen.best;
  const resale = memory.at(id, false, time);
  return {
    id,
    secondsToMaturity: maturity - time,
    tickGranularity,
    position,
    ...(bestBidTick === undefined ? {} : { bestBidTick }),
    ...(bestAskTick === undefined ? {} : { bestAskTick }),
    ...(resale ? { resale } : {}),
    ...(redeemable === undefined ? {} : { redeemable }),
    ...(lenderFee === undefined ? {} : { lenderFee }),
  };
};
