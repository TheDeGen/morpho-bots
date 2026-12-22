import type { DeskMarket } from './desk';
import type { FlowMemory } from './flow';
import type { MarketView, Position } from './types';

/** Builds what a strategy sees of one Market at `time`, the same way for a backtest and live. */
export const marketViewOf = (
  market: DeskMarket,
  time: number,
  seen: {
    position: Position;
    best: { bestBidTick?: number; bestAskTick?: number };
    memory: FlowMemory;
  },
): MarketView => {
  const { id, maturity, tickGranularity } = market;
  const { position, memory } = seen;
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
  };
};
