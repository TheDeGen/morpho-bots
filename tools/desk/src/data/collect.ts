import type { Address, Hex } from 'viem';

import { getAddress, isAddress, isAddressEqual, isHex, zeroAddress } from 'viem';
import { z } from 'zod';

import type { BadDebtRecord, Dataset, MarketRecord, OfferRecord, TradeRecord } from './types';

import { tickPrice, YEAR } from '../domain/rates';
import { DeskApiError } from '../errors';
import { mapConcurrent, readAll, readApi, readPage } from './api';

/** The venue the desk trades: USDC loans on Base, idle cash in Blue's cbBTC/USDC Market. */
export const VENUE = {
  chainId: 8453,
  loanToken: getAddress('0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'),
  blueMarketId: '0x9103c3b4e834476c9a62ea009ba2c884ee42e94e6e314a26f04d312434191836',
} as const;

const USDC = 1e6;
const WAD = 1e18;
/** At and above this a cap is a cancellation sentinel or stands for no cap. */
const UNCAPPED = 1e30;
const CONCURRENCY = 10;
/** A maker with more than one page is read in this many creation windows at once. */
const WINDOWS = 24;
const LAUNCH = 1_784_000_000;
/** What each take leaves in the transaction list, once per side. */
export const TAKE_EVENTS = 'borrow,lend,exit_lend_secondary,exit_borrow_secondary';
const LOSS_EVENTS = 'partial_liquidation,full_liquidation';

const address = z
  .string()
  .refine((value) => isAddress(value))
  .transform((value) => getAddress(value));
export const hexSchema = z.custom<Hex>((value) => isHex(value));
const amount = z.string().transform(Number);

const marketSchema = z
  .object({
    market_id: hexSchema,
    maturity: z.number(),
    listed: z.boolean(),
    tick_granularity: z.number(),
    total_units: amount,
    collaterals: z.array(z.object({ token: address })),
  })
  .transform((market): MarketRecord => ({
    id: market.market_id,
    maturity: market.maturity,
    listed: market.listed,
    tickGranularity: market.tick_granularity,
    totalUnits: market.total_units / USDC,
    collaterals: market.collaterals.map((collateral) => collateral.token),
  }));

export const takeSchema = z.object({
  tx_hash: hexSchema,
  market_id: hexSchema,
  created_at: z.number(),
  data: z.object({
    maker: address,
    taker: address,
    buyer: address,
    group: hexSchema,
    consumed: z.string(),
    take_units: amount,
    buyer_assets: amount,
    seller_assets: amount,
  }),
});

const lossSchema = z.object({
  market_id: hexSchema,
  created_at: z.number(),
  data: z.object({ bad_debt: amount }),
});

const offerSchema = z.object({
  market_id: hexSchema,
  market: z.object({ loan_token: address }),
  buy: z.boolean(),
  start: z.number(),
  expiry: z.number(),
  tick: z.number(),
  parsed_ratifier_data: z
    .object({
      rate_per_second_wad: amount.optional(),
      allowed_taker: address.optional(),
      parsed_sub_ratifier_data: z
        .object({ rate_per_second_wad: amount.optional(), allowed_taker: address.optional() })
        .nullish(),
    })
    .nullish(),
});

const groupSchema = z.object({
  id: hexSchema,
  status: z.enum(['scheduled', 'active', 'filled', 'expired', 'cancelled']),
  created_at: z.number(),
  max_units: amount,
  max_assets: amount,
  consumed: amount,
  offers: z.array(offerSchema),
});

const usdc = (raw: number) => (raw >= UNCAPPED ? Number.MAX_SAFE_INTEGER : raw / USDC);

const offersOf = (maker: Address, group: z.infer<typeof groupSchema>): OfferRecord[] =>
  group.offers
    .filter((offer) => isAddressEqual(offer.market.loan_token, VENUE.loanToken))
    .map((offer) => {
      const outer = offer.parsed_ratifier_data;
      const inner = outer?.parsed_sub_ratifier_data;
      const perSecond = outer?.rate_per_second_wad ?? inner?.rate_per_second_wad;
      const takerLimit = outer?.allowed_taker ?? inner?.allowed_taker ?? zeroAddress;
      return {
        group: group.id,
        market: offer.market_id,
        maker,
        makerBuys: offer.buy,
        start: offer.start,
        expiry: offer.expiry,
        created: group.created_at,
        status: group.status,
        ...(perSecond === undefined
          ? { price: tickPrice(offer.tick) }
          : { rate: (perSecond * YEAR) / WAD }),
        cap: usdc(group.max_units > 0 ? group.max_units : group.max_assets),
        capInAssets: group.max_units === 0,
        consumed: usdc(group.consumed),
        restricted: !isAddressEqual(takerLimit, zeroAddress),
      };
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

const STATUSES = ['active', 'filled', 'expired', 'cancelled'] as const;

const readStatus = async (maker: Address, asOf: number, status: (typeof STATUSES)[number]) => {
  const path = `/v0/midnight/users/${maker}/offer-groups`;
  const query = {
    chain_ids: VENUE.chainId,
    loan_assets: VENUE.loanToken,
    statuses: status,
    sort_by: 'created_at',
    limit: 100,
  };
  const first = await readPage(path, groupSchema, { ...query, created_at_lte: asOf });
  if (first.cursor === undefined) return first.items;
  const width = Math.ceil((asOf - LAUNCH) / WINDOWS);
  const windows = Array.from({ length: WINDOWS }, (_, index) => LAUNCH + index * width);
  const groups = await mapConcurrent(windows, 6, (from) =>
    readAll(path, groupSchema, {
      ...query,
      created_at_gte: from,
      created_at_lte: Math.min(asOf, from + width - 1),
    }),
  );
  return groups.flat();
};

/** Each status is its own query, since the API times out on a busy maker's combined history. */
const readOffers = async (maker: Address, asOf: number) => {
  const groups: z.infer<typeof groupSchema>[] = [];
  for (const status of STATUSES) groups.push(...(await readStatus(maker, asOf, status)));
  return groups.flatMap((group) => offersOf(maker, group));
};

/** Reads every maker's offers, giving those that fail a second, unhurried chance. */
const readMakers = async (
  makers: readonly Address[],
  asOf: number,
  log: (line: string) => void,
) => {
  const offers: OfferRecord[] = [];
  const pass = async (batch: readonly Address[], concurrency: number) => {
    const failed: Address[] = [];
    await mapConcurrent(batch, concurrency, async (maker) => {
      try {
        const read = await readOffers(maker, asOf);
        for (const offer of read) offers.push(offer);
      } catch (error) {
        if (!(error instanceof DeskApiError)) throw error;
        failed.push(maker);
        log(`${maker}: ${error.message}`);
      }
    });
    log(`${batch.length - failed.length}/${batch.length} makers read, ${offers.length} offers`);
    return failed;
  };
  const failed = await pass(makers, CONCURRENCY);
  const unread = failed.length === 0 ? [] : await pass(failed, 2);
  return { offers, unread };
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

/**
 * Records the venue's whole history from the public API: Markets, takes, bad debt, Blue's rate, and
 * every offer of each maker that ever traded.
 * @remarks A maker that never traded is absent, so the rebuilt book can miss its offers.
 */
export const collect = async (log: (line: string) => void): Promise<Dataset> => {
  const asOf = Math.floor(Date.now() / 1000);
  const markets = await readMarkets();
  const history = await mapConcurrent(markets, CONCURRENCY, async (market) => {
    const path = `/v0/midnight/markets/${market.id}/transactions`;
    const query = { limit: 1000, created_at_lte: asOf };
    const takes = await readAll(path, takeSchema, { ...query, event_types: TAKE_EVENTS });
    const losses =
      takes.length === 0
        ? []
        : await readAll(path, lossSchema, { ...query, event_types: LOSS_EVENTS });
    return { takes, losses };
  });
  const trades = tradesOf(history.flatMap((market) => market.takes));
  const badDebt = history
    .flatMap((market) => market.losses)
    .filter((loss) => loss.data.bad_debt > 0)
    .map((loss): BadDebtRecord => ({
      t: loss.created_at,
      market: loss.market_id,
      units: loss.data.bad_debt / USDC,
    }));
  log(`${markets.length} markets, ${trades.length} trades`);
  const makers = [...new Set(trades.map((trade) => trade.maker))];
  const { offers, unread } = await readMakers(makers, asOf, log);
  const [recent, inception] = await Promise.all([
    readBlueRates('ninety_days'),
    readBlueRates('one_year'),
  ]);
  const firstRecent = recent[0]?.t ?? Number.POSITIVE_INFINITY;
  const blue = [...inception.filter((point) => point.t < firstRecent), ...recent];
  return { asOf, unread, markets, trades, offers, badDebt, blue };
};
