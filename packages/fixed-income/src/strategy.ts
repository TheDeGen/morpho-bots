import type { DeskQuote, DeskView, MarketView, Strategy } from './types';

import { clampTick, holdingRate, makerTick, priceAt, tickPrice } from './rates';

const DAY = 86_400;
const YEAR_DAYS = 365;
const PAR_TICK = 6_744;

/** The desk's whole risk appetite and pricing. Rates are simple annual fractions. */
export type DeskConfig = {
  /** Yield over expected floating a loan must earn before the desk lends. */
  lendingEdge: number;
  /** Extra yield demanded per year to maturity, for the risk that floating rises. */
  termPremium: number;
  /** Yield below expected floating plus term premium at which the desk resells, negative above it. */
  resaleEdge: number;
  /** Rate asked above the lending minimum when no rival bid sets one. */
  uncontestedMarkup: number;
  /** Price ticks by which the desk beats the best rival. */
  improvementTicks: number;
  /** Share of the expected resale gain that the desk gives up to win a loan. */
  resalePull: number;
  /** Days ahead for which resale demand is counted on. */
  resaleHorizonDays: number;
  /** How far toward the rate lenders lately accepted the desk holds out when it resells, 0 to 1. */
  resalePatience: number;
  /**
   * What `lendingEdge` falls to where repaid cash covers a whole offer, since the desk expects to
   * redeem such a loan at par at once. Never negative: somebody else may take the cash first, and
   * the desk then keeps the loan.
   */
  coveredEdge: number;
  /** Largest share of equity in one Market. */
  maximumMarketShare: number;
  /** Largest share of equity lent out, the rest staying in Blue. */
  maximumLentShare: number;
  /** Largest size of one offer, in USDC. */
  maximumOffer: number;
  /** Smallest offer worth publishing, in USDC. */
  minimumOffer: number;
  /** The desk neither lends nor resells closer to maturity than this. */
  minimumDays: number;
  /** The desk doesn't lend beyond this. */
  maximumDays: number;
  /** How far Blue's rate is expected to keep moving away from its average, as a share of the gap. */
  trendFollowing: number;
};

/** The desk's first settings, kept as the yardstick for later ones. */
const BASELINE: DeskConfig = {
  lendingEdge: 0.01,
  termPremium: 0.01,
  resaleEdge: 0,
  uncontestedMarkup: 0.01,
  improvementTicks: 3,
  resalePull: 0,
  resaleHorizonDays: 3,
  resalePatience: 0,
  coveredEdge: 0.01,
  maximumMarketShare: 0.5,
  maximumLentShare: 1,
  maximumOffer: 5_000,
  minimumOffer: 11,
  minimumDays: 1,
  maximumDays: 120,
  trendFollowing: -0.5,
};

/**
 * Settings for about 10,000 USDC. `demand` lends more cheaply where loans lately resold well or
 * can be redeemed at once, and follows Blue's trend; RESULTS.md says what each part was worth.
 */
export const CONFIGS = {
  baseline: BASELINE,
  demand: {
    ...BASELINE,
    improvementTicks: 2,
    resalePull: 0.5,
    resalePatience: 0.25,
    coveredEdge: 0,
    trendFollowing: 0.5,
  },
} satisfies Record<string, DeskConfig>;

/** Yield the desk expects to forgo in Blue by holding a loan to `secondsToMaturity`. */
export const fairRate = (
  view: Pick<DeskView, 'floatingRate' | 'floatingAverage'>,
  config: Pick<DeskConfig, 'trendFollowing' | 'termPremium'>,
  secondsToMaturity: number,
) => {
  const { trendFollowing, termPremium } = config;
  const moved = view.floatingRate - view.floatingAverage;
  const floating = view.floatingRate + trendFollowing * moved;
  return floating + (termPremium * secondsToMaturity) / (YEAR_DAYS * DAY);
};

/** Yield the desk expects to gain by reselling one more loan here, given recent demand. */
const expectedResaleGain = (view: DeskView, market: MarketView, config: DeskConfig) => {
  if (!market.resale) return 0;
  const spread = fairRate(view, config, market.secondsToMaturity) - market.resale.rate;
  const waiting = market.position.value + config.maximumOffer / 2;
  const sold = 1 - Math.exp((-market.resale.perDay * config.resaleHorizonDays) / waiting);
  return Math.max(0, spread) * sold;
};

const lendTick = (view: DeskView, market: MarketView, config: DeskConfig) => {
  const { secondsToMaturity: seconds, tickGranularity: spacing } = market;
  const pull = config.resalePull * expectedResaleGain(view, market, config);
  const fair = fairRate(view, config, seconds) + (market.lenderFee ?? 0);
  const usual = fair + config.lendingEdge - pull;
  const isCovered = (market.redeemable ?? 0) >= config.maximumOffer;
  const minimum = isCovered ? Math.min(usual, fair + config.coveredEdge) : usual;
  const dearest = makerTick(priceAt(minimum, seconds), true, spacing);
  const wanted =
    market.bestBidTick === undefined
      ? makerTick(priceAt(minimum + config.uncontestedMarkup, seconds), true, spacing)
      : market.bestBidTick + config.improvementTicks * spacing;
  return clampTick(Math.min(dearest, wanted));
};

const resaleTick = (view: DeskView, market: MarketView, config: DeskConfig) => {
  const { secondsToMaturity: seconds, tickGranularity: spacing } = market;
  const fair = fairRate(view, config, seconds);
  const accepted = Math.max(0, fair - (market.resale?.rate ?? fair));
  const edge = Math.max(config.resaleEdge, config.resalePatience * accepted);
  const cheapest = makerTick(priceAt(Math.max(0, fair - edge), seconds), false, spacing);
  const wanted =
    market.bestAskTick === undefined
      ? cheapest
      : market.bestAskTick - config.improvementTicks * spacing;
  return clampTick(Math.max(cheapest, wanted, (market.bestBidTick ?? 0) + spacing));
};

/** Where the desk would lend in a Market and resell loans of it, whatever it holds or could afford. */
export const quotedTicks = (view: DeskView, market: MarketView, config: DeskConfig) => ({
  lend: lendTick(view, market, config),
  resell: resaleTick(view, market, config),
});

/** One over the share of the roomiest Market's room below which another leaves the shared buys. */
const FULL_DIVISOR = 4;

/**
 * The size every buy shares. The quoter publishes them as one group with one cap, so the Market with
 * the least room sets it, unless that Market is so full that it is left out.
 */
const sharedBuy = (rooms: ReadonlyMap<string, number>, minimum: number) => {
  const largest = Math.max(0, ...rooms.values());
  const buyers = new Map(
    [...rooms].filter(([, room]) => room >= minimum && room * FULL_DIVISOR >= largest),
  );
  return { buyers, size: Math.min(...buyers.values()) };
};

/**
 * The desk's strategy: lend a little better than the best rival while the rate still beats Blue by
 * the configured edge, and resell held loans to lenders who accept less.
 * @remarks Every buy draws on the same cash, so buys can add up to more than the desk holds. One
 * Midnight group caps them all, as {@link sharedBuy} says.
 */
export const deskStrategy =
  (config: DeskConfig): Strategy =>
  (view) => {
    const lent = view.markets.reduce((sum, market) => sum + market.position.value, 0);
    const room = Math.min(view.cash, view.equity * config.maximumLentShare - lent);
    const quotes: DeskQuote[] = [];
    const push = (
      market: MarketView,
      offer: { tick: number; makerBuys: boolean },
      units: number,
    ) => {
      if (offer.tick >= PAR_TICK || units * tickPrice(offer.tick) < config.minimumOffer) return;
      const rate = holdingRate(offer, market.secondsToMaturity, market.tickGranularity);
      quotes.push({ market: market.id, makerBuys: offer.makerBuys, rate, units });
    };
    const open = view.markets.flatMap((market) => {
      const days = market.secondsToMaturity / DAY;
      if (days < config.minimumDays) return [];
      const { lend, resell } = quotedTicks(view, market, config);
      const crosses = market.bestAskTick !== undefined && lend >= market.bestAskTick;
      return [{ market, lend, resell, lends: days <= config.maximumDays && !crosses }];
    });
    const rooms = new Map(
      open
        .filter(({ lends }) => lends)
        .map(({ market }) => {
          const marketRoom = view.equity * config.maximumMarketShare - market.position.value;
          return [market.id, Math.min(room, marketRoom, config.maximumOffer)];
        }),
    );
    const { buyers, size } = sharedBuy(rooms, config.minimumOffer);
    for (const { market, lend, resell } of open) {
      if (buyers.has(market.id))
        push(market, { tick: lend, makerBuys: true }, size / tickPrice(lend));
      if (market.position.units > 0)
        push(market, { tick: resell, makerBuys: false }, market.position.units);
    }
    return quotes;
  };
