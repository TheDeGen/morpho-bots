import type { Address, Hex } from 'viem';

/** One Midnight Market, in the dataset's plain form. Amounts everywhere are whole loan tokens. */
export type MarketRecord = {
  id: Hex;
  /** Unix seconds. */
  maturity: number;
  collaterals: readonly Address[];
  listed: boolean;
  tickGranularity: number;
  totalUnits: number;
};

/** One take, read once although the API reports a leg for each side. */
export type TradeRecord = {
  t: number;
  market: Hex;
  maker: Address;
  taker: Address;
  group: Hex;
  /** Whether the maker bought units, so the taker sold them (borrowed, or exited a loan). */
  makerBuys: boolean;
  units: number;
  /** What the maker paid or received, which the settlement fee never touches. */
  assets: number;
  tx: Hex;
};

/** One maker offer in one market, with its group's cap and the interval it could be taken in. */
export type OfferRecord = {
  group: Hex;
  market: Hex;
  maker: Address;
  makerBuys: boolean;
  start: number;
  /** Expiry as signed; a cancelled offer ended earlier, at an unrecorded time. */
  expiry: number;
  created: number;
  status: 'scheduled' | 'active' | 'filled' | 'expired' | 'cancelled';
  /** Fixed price for a price offer; absent for a rate offer. */
  price?: number;
  /** Simple annual rate for a rate offer, whose price follows time to maturity. */
  rate?: number;
  /** Group cap in units, or in loan assets when `capInAssets`. */
  cap: number;
  capInAssets: boolean;
  consumed: number;
  restricted: boolean;
};

/** Loss realized on one market's lenders by a liquidation. */
export type BadDebtRecord = { t: number; market: Hex; units: number };

/** One Morpho Blue supply rate observation, as an annual yield. */
export type BlueRateRecord = { t: number; supplyApy: number };

export type Dataset = {
  /** When collection started, so what happened later is absent. */
  asOf: number;
  /** Makers whose offers the API failed to return, so the rebuilt book misses them. */
  unread: readonly Address[];
  markets: readonly MarketRecord[];
  trades: readonly TradeRecord[];
  offers: readonly OfferRecord[];
  badDebt: readonly BadDebtRecord[];
  blue: readonly BlueRateRecord[];
};
