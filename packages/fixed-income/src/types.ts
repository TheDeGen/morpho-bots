import type { Address, Hex } from 'viem';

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
  /** Cash borrowers repaid early, for which a loan here can be redeemed at par today. */
  redeemable?: number;
  /** Yearly share of a loan that the protocol charges its lender, absent while it charges none. */
  lenderFee?: number;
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

/** What pricing needs to know of a Market. */
export type LoanMarket = {
  id: Hex;
  maturity: number;
  tickGranularity: number;
  /** Yearly share of a loan that the protocol charges its lender, absent while it charges none. */
  lenderFee?: number;
};

/** A take of somebody else's public offer. Whoever quoted better would have won it instead. */
export type PublicTake = {
  t: number;
  market: Hex;
  makerBuys: boolean;
  units: number;
  price: number;
};

/** One Midnight Market in plain form. Amounts everywhere are whole loan tokens. */
export type MarketRecord = LoanMarket & {
  collaterals: readonly Address[];
  listed: boolean;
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

/** Cash that borrowers or liquidators repaid into a Market, or, when negative, lenders withdrew. */
export type CashMove = { t: number; market: Hex; units: number };

/** One Morpho Blue supply rate observation, as an annual yield. */
export type BlueRateRecord = { t: number; supplyApy: number };
