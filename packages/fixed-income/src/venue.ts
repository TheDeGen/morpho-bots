import type { Address, Hex } from 'viem';

import { getAddress, isAddress, isAddressEqual, isHex } from 'viem';
import { z } from 'zod';

import type { CashMove, MarketRecord, PublicTake, TradeRecord } from './types';

import { mapConcurrent, readAll, readApi } from './api';
import { MorphoApiError } from './errors';
import { YEAR } from './rates';

/** The venue the desk trades: USDC loans on Base, idle cash in Blue's cbBTC/USDC Market. */
export const VENUE = {
  chainId: 8453,
  loanToken: getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
  blueMarketId: '0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836',
} as const;

const USDC = 1e6;
const WAD = 1e18;
/** The Router lists no smaller offer, in USDC, though a filled one can shrink below it. */
export const MINIMUM_LISTED = 10;
/** What each take leaves in the transaction list, once per side. */
export const TAKE_EVENTS = 'borrow,lend,exit_lend_secondary,exit_borrow_secondary';

export const addressSchema = z
  .string()
  .refine((value) => isAddress(value))
  .transform((value) => getAddress(value));
export const hexSchema = z.custom<Hex>((value) => isHex(value));
const amount = z.string().transform(Number);
const groupSchema = z.object({ data: z.unknown() });

const marketSchema = z
  .object({
    market_id: hexSchema,
    maturity: z.number(),
    listed: z.boolean(),
    tick_granularity: z.number(),
    continuous_fee_rate: amount,
    total_units: amount,
    collaterals: z.array(z.object({ token: addressSchema })),
  })
  .transform((market): MarketRecord => ({
    id: market.market_id,
    maturity: market.maturity,
    listed: market.listed,
    tickGranularity: market.tick_granularity,
    ...(market.continuous_fee_rate > 0
      ? { lenderFee: (market.continuous_fee_rate * YEAR) / WAD }
      : {}),
    totalUnits: market.total_units / USDC,
    collaterals: market.collaterals.map((collateral) => collateral.token),
  }));

export const takeSchema = z.object({
  tx_hash: hexSchema,
  market_id: hexSchema,
  created_at: z.number(),
  data: z.object({
    maker: addressSchema,
    taker: addressSchema,
    buyer: addressSchema,
    group: hexSchema,
    consumed: z.string(),
    take_units: amount,
    buyer_assets: amount,
    seller_assets: amount,
  }),
});

/** Joins the two legs of each take into one trade, oldest first. */
export const tradesOf = (takes: readonly z.infer<typeof takeSchema>[]) => {
  const trades = new Map<string, TradeRecord>();
  for (const take of takes) {
    const { data } = take;
    const makerBuys = isAddressEqual(data.buyer, data.maker);
    const key = [take.tx_hash, data.group, data.consumed, data.taker, data.take_units].join(':');
    trades.set(key, {
      t: take.created_at,
      market: take.market_id,
      maker: data.maker,
      taker: data.taker,
      group: data.group,
      makerBuys,
      units: data.take_units / USDC,
      assets: (makerBuys ? data.buyer_assets : data.seller_assets) / USDC,
      tx: take.tx_hash,
    });
  }
  return [...trades.values()].toSorted((left, right) => left.t - right.t);
};

const blueSchema = z.object({
  data: z.array(z.object({ timestamp: z.number(), supply_apy: z.number().nullable() })),
});

/** Blue's supply yield history over one of the API's lookbacks. */
export const readBlueRates = async (lookback: string) => {
  const path = `/v0/blue/markets/${VENUE.chainId}:${VENUE.blueMarketId}/apy/history`;
  const history = blueSchema.parse(await readApi(path, { lookback }));
  return history.data.flatMap((point) =>
    point.supply_apy === null ? [] : [{ t: point.timestamp, supplyApy: point.supply_apy }],
  );
};

/** Every listed or traded Market of the venue. */
export const readMarkets = () =>
  readAll('/v0/midnight/markets', marketSchema, {
    chain_ids: VENUE.chainId,
    loan_assets: VENUE.loanToken,
    limit: 1000,
  });

const isPublic = async (group: Hex) => {
  try {
    const path = `/v0/midnight/offer-groups/${group}`;
    return groupSchema.parse(await readApi(path, { chain_id: VENUE.chainId })).data !== null;
  } catch (error) {
    if (error instanceof MorphoApiError && error.status === 404) return false;
    throw error;
  }
};

/** Takes of publicly listed offers since `from`, oldest first. */
export const readTakes = async (
  markets: readonly MarketRecord[],
  from: number,
  until: number,
): Promise<PublicTake[]> => {
  const legs = await mapConcurrent(
    markets.filter((market) => market.totalUnits > 0),
    8,
    (market) =>
      readAll(`/v0/midnight/markets/${market.id}/transactions`, takeSchema, {
        limit: 1000,
        event_types: TAKE_EVENTS,
        created_at_gte: from,
        created_at_lte: until - 1,
      }),
  );
  const trades = tradesOf(legs.flat());
  const groups = [...new Set(trades.map((trade) => trade.group))];
  const listed = await mapConcurrent(groups, 8, isPublic);
  const visible = new Set(groups.filter((_, index) => listed[index]));
  return trades
    .filter((trade) => visible.has(trade.group) && trade.units > 0 && trade.assets < trade.units)
    .map(({ t, market, makerBuys, units, assets }) => ({
      t,
      market,
      makerBuys,
      units,
      price: assets / units,
    }));
};

/** Blue's supply yield now and over the last thirty days. */
export const readFloating = async () => {
  const points = await readBlueRates('thirty_days');
  const latest = points.at(-1);
  if (!latest) throw new MorphoApiError('Blue APY history', 'no observations');
  const total = points.reduce((sum, point) => sum + point.supplyApy, 0);
  return { floatingRate: latest.supplyApy, floatingAverage: total / points.length };
};

/** Whatever moves a Market's repaid cash. */
export const CASH_EVENTS =
  'exit_borrow_primary,exit_lend_primary,partial_liquidation,full_liquidation';

export const cashSchema = z
  .object({
    market_id: hexSchema,
    event_type: z.string(),
    created_at: z.number(),
    data: z.object({ units: amount.optional(), repaid_units: amount.optional() }),
  })
  .transform(({ market_id: market, event_type: type, created_at: t, data }): CashMove => {
    const units = (data.units ?? data.repaid_units ?? 0) / USDC;
    return { t, market, units: type === 'exit_lend_primary' ? -units : units };
  });

/** Repayments into Markets and withdrawals from them in `[from, until)`. */
export const readCashMoves = async (
  markets: readonly Pick<MarketRecord, 'id'>[],
  from: number,
  until: number,
): Promise<CashMove[]> => {
  const moves = await mapConcurrent(markets, 8, ({ id }) =>
    readAll(`/v0/midnight/markets/${id}/transactions`, cashSchema, {
      limit: 1000,
      event_types: CASH_EVENTS,
      created_at_gte: from,
      created_at_lte: until - 1,
    }),
  );
  return moves.flat();
};

const positionSchema = z.object({ market_id: hexSchema, credit: amount });

/** What `account` holds in each of the venue's Markets, in units. */
export const readCredit = async (account: Address): Promise<ReadonlyMap<Hex, number>> => {
  const positions = await readAll(`/v0/midnight/users/${account}/positions`, positionSchema, {
    chain_ids: VENUE.chainId,
    limit: 100,
  });
  return new Map(positions.map(({ market_id: market, credit }) => [market, credit / USDC]));
};
