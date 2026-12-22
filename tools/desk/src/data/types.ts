import type { BlueRateRecord, CashMove, MarketRecord, TradeRecord } from '@repo/fixed-income';
import type { Address, Hex } from 'viem';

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

export type Dataset = {
  /** When collection started, so what happened later is absent. */
  asOf: number;
  /** Makers whose offers the API failed to return, so the rebuilt book misses them. */
  unread: readonly Address[];
  markets: readonly MarketRecord[];
  trades: readonly TradeRecord[];
  offers: readonly OfferRecord[];
  badDebt: readonly BadDebtRecord[];
  /** Repayments and withdrawals, oldest first. */
  cash: readonly CashMove[];
  blue: readonly BlueRateRecord[];
};
