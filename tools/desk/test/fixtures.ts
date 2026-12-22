import type { MarketRecord, TradeRecord } from '@repo/fixed-income';
import type { Address, Hex } from 'viem';

import { getAddress, pad, toHex } from 'viem';

import type { Dataset, OfferRecord } from '../src/data/types';

export const T0 = 1_790_000_000;
export const DAY = 86_400;
export const MARKET: Hex = pad('0x01');
export const RIVAL: Address = getAddress(pad('0xa1', { size: 20 }));
const TAKER: Address = getAddress(pad('0xb2', { size: 20 }));

export const groupId = (index: number) => pad(toHex(index));

export const marketRecord = (overrides: Partial<MarketRecord> = {}): MarketRecord => ({
  id: MARKET,
  maturity: T0 + 60 * DAY,
  collaterals: [],
  listed: true,
  tickGranularity: 4,
  totalUnits: 100_000,
  ...overrides,
});

export const offerRecord = (overrides: Partial<OfferRecord> = {}): OfferRecord => ({
  group: groupId(1),
  market: MARKET,
  maker: RIVAL,
  makerBuys: true,
  start: T0 - DAY,
  expiry: T0 + 50 * DAY,
  created: T0 - DAY,
  status: 'active',
  rate: 0.08,
  cap: 1_000_000,
  capInAssets: false,
  consumed: 0,
  restricted: false,
  ...overrides,
});

export const tradeRecord = (overrides: Partial<TradeRecord> = {}): TradeRecord => ({
  t: T0 + 3_600,
  market: MARKET,
  maker: RIVAL,
  taker: TAKER,
  group: groupId(1),
  makerBuys: true,
  units: 1_000,
  assets: 987,
  tx: groupId(99),
  ...overrides,
});

/** The period most backtests here cover. */
export const PERIOD = { start: T0, end: T0 + 10 * DAY, interval: 300, unreplacedLife: 3_600 };

export const dataset = (overrides: Partial<Dataset> = {}): Dataset => ({
  asOf: T0 + 90 * DAY,
  unread: [],
  markets: [marketRecord()],
  trades: [],
  offers: [],
  cash: [],
  badDebt: [],
  blue: [{ t: T0 - 40 * DAY, supplyApy: 0.04 }],
  ...overrides,
});
