import type { Hex } from 'viem';

import type { Flow } from './flow';

/** One offer the desk wants resting. Its price follows time to maturity at a constant rate. */
export type DeskQuote = {
  market: Hex;
  makerBuys: boolean;
  /** Simple annual rate the desk lends at, or gives up when it sells. */
  rate: number;
  units: number;
};

/** Units held in one Market and their value at cost plus accrued interest, in USDC. */
export type Position = { units: number; value: number };

/** What the desk sees of one Market when it decides. */
export type MarketView = {
  id: Hex;
  secondsToMaturity: number;
  tickGranularity: number;
  /** Tick of the highest competing buy offer, absent with no public bid. */
  bestBidTick?: number;
  /** Tick of the lowest competing sell offer, absent with no public ask. */
  bestAskTick?: number;
  position: Position;
  /** Takes of sell offers lately: what lenders accepted for existing loans. */
  resale?: Flow;
};

/** Everything a strategy decides from, all observable at `time`. */
export type DeskView = {
  time: number;
  cash: number;
  equity: number;
  /** Blue's current supply yield, which idle cash earns. */
  floatingRate: number;
  /** Longer average of Blue's supply yield. */
  floatingAverage: number;
  markets: readonly MarketView[];
};

/** A pure decision: the complete set of offers the desk wants resting now. */
export type Strategy = (view: DeskView) => DeskQuote[];
