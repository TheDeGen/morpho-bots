import type { MarketRecord } from '@repo/fixed-income';
import type { Address, Hex } from 'viem';

import {
  MorphoApiError,
  TAKE_EVENTS,
  VENUE,
  YEAR,
  addressSchema,
  hexSchema,
  mapConcurrent,
  readAll,
  readBlueRates,
  readCashMoves,
  readMarkets,
  readPage,
  takeSchema,
  tickPrice,
  tradesOf,
} from '@repo/fixed-income';
import { isAddressEqual, zeroAddress } from 'viem';
import { z } from 'zod';

import type { BadDebtRecord, Dataset, OfferRecord } from './types';

const USDC = 1e6;
const WAD = 1e18;
/** At and above this a cap is a cancellation sentinel or stands for no cap. */
const UNCAPPED = 1e30;
const CONCURRENCY = 10;
/** A maker with more than one page is read in this many creation windows at once. */
const WINDOWS = 24;
const LAUNCH = 1_784_000_000;
const LOSS_EVENTS = 'partial_liquidation,full_liquidation';

const amount = z.string().transform(Number);

const lossSchema = z.object({
  market_id: hexSchema,
  created_at: z.number(),
  data: z.object({ bad_debt: amount }),
});

const offerSchema = z.object({
  market_id: hexSchema,
  market: z.object({ loan_token: addressSchema }),
  buy: z.boolean(),
  start: z.number(),
  expiry: z.number(),
  tick: z.number(),
  parsed_ratifier_data: z
    .object({
      rate_per_second_wad: amount.optional(),
      allowed_taker: addressSchema.optional(),
      parsed_sub_ratifier_data: z
        .object({ rate_per_second_wad: amount.optional(), allowed_taker: addressSchema.optional() })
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

const STATUSES = ['active', 'filled', 'expired', 'cancelled'] as const;

const readStatus = async (maker: Address, asOf: number, status: (typeof STATUSES)[number]) => {
  const path = `/v0/midnight/users/${maker}/offer-groups`;
  const query = {
    chain_ids: VENUE.chainId,
    loan_assets: VENUE.loanToken,
    statuses: status,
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

const readLosses = async (market: Hex, asOf: number) => {
  const losses = await readAll(`/v0/midnight/markets/${market}/transactions`, lossSchema, {
    limit: 1000,
    created_at_lte: asOf,
    event_types: LOSS_EVENTS,
  });
  return losses.filter((loss) => loss.data.bad_debt > 0);
};

/** The Markets among `markets` whose lenders ever lost money to bad debt. */
export const readDamaged = async (markets: readonly MarketRecord[]) => {
  const now = Math.floor(Date.now() / 1000);
  const lent = markets.filter((market) => market.totalUnits > 0);
  const losses = await mapConcurrent(lent, CONCURRENCY, ({ id }) => readLosses(id, now));
  return new Set(lent.filter((_, index) => losses[index]!.length > 0).map(({ id }) => id));
};

/** Each status is its own unsorted query: the API times out on a busy maker's history otherwise. */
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
        if (!(error instanceof MorphoApiError)) throw error;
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

/**
 * Records the venue's whole history from the public API: Markets, takes, bad debt, repaid cash, Blue's rate, and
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
    if (takes.length === 0) return { takes, losses: [], cash: [] };
    const [losses, cash] = await Promise.all([
      readLosses(market.id, asOf),
      readCashMoves([market], 0, asOf + 1),
    ]);
    return { takes, losses, cash };
  });
  const trades = tradesOf(history.flatMap((market) => market.takes));
  const badDebt = history
    .flatMap((market) => market.losses)
    .map((loss): BadDebtRecord => ({
      t: loss.created_at,
      market: loss.market_id,
      units: loss.data.bad_debt / USDC,
    }));
  const cash = history.flatMap((market) => market.cash).toSorted((left, right) => left.t - right.t);
  log(`${markets.length} markets, ${trades.length} trades`);
  const makers = [...new Set(trades.map((trade) => trade.maker))];
  const { offers, unread } = await readMakers(makers, asOf, log);
  const [recent, inception] = await Promise.all([
    readBlueRates('ninety_days'),
    readBlueRates('one_year'),
  ]);
  const firstRecent = recent[0]?.t ?? Number.POSITIVE_INFINITY;
  const blue = [...inception.filter((point) => point.t < firstRecent), ...recent];
  return { asOf, unread, markets, trades, offers, badDebt, cash, blue };
};
