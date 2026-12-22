import type { DeskQuote, DeskView, MarketView, Strategy } from './types';

import { holdingRate, makerTick, priceAt, tickPrice } from './rates';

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
  /** Weight of Blue's average, against its latest rate, in expected floating. */
  meanReversion: number;
};

/**
 * Settings for about 10,000 USDC. The edges come from the middle of the range that did well from
 * mid-August through October 2026. `improvementTicks` was raised from 1 after stress tests on later
 * data too, because it holds up better when rivals answer.
 */
export const DEFAULT_CONFIG: DeskConfig = {
  lendingEdge: 0.01,
  termPremium: 0.01,
  resaleEdge: 0,
  improvementTicks: 3,
  uncontestedMarkup: 0.01,
  maximumMarketShare: 0.5,
  maximumLentShare: 1,
  maximumOffer: 5_000,
  minimumOffer: 11,
  minimumDays: 1,
  maximumDays: 120,
  meanReversion: 0.5,
};

/** Yield the desk expects to forgo in Blue by holding a loan to `secondsToMaturity`. */
export const fairRate = (
  view: Pick<DeskView, 'floatingRate' | 'floatingAverage'>,
  config: Pick<DeskConfig, 'meanReversion' | 'termPremium'>,
  secondsToMaturity: number,
) => {
  const { meanReversion, termPremium } = config;
  const floating = view.floatingAverage * meanReversion + view.floatingRate * (1 - meanReversion);
  return floating + (termPremium * secondsToMaturity) / (YEAR_DAYS * DAY);
};

const lendTick = (view: DeskView, market: MarketView, config: DeskConfig) => {
  const { secondsToMaturity: seconds, tickGranularity: spacing } = market;
  const minimum = fairRate(view, config, seconds) + config.lendingEdge;
  const dearest = makerTick(priceAt(minimum, seconds), true, spacing);
  const wanted =
    market.bestBidTick === undefined
      ? makerTick(priceAt(minimum + config.uncontestedMarkup, seconds), true, spacing)
      : market.bestBidTick + config.improvementTicks * spacing;
  const tick = Math.min(dearest, wanted);
  return market.bestAskTick !== undefined && tick >= market.bestAskTick ? undefined : tick;
};

const resaleTick = (view: DeskView, market: MarketView, config: DeskConfig) => {
  const { secondsToMaturity: seconds, tickGranularity: spacing } = market;
  const maximum = Math.max(0, fairRate(view, config, seconds) - config.resaleEdge);
  const cheapest = makerTick(priceAt(maximum, seconds), false, spacing);
  const wanted =
    market.bestAskTick === undefined
      ? cheapest
      : market.bestAskTick - config.improvementTicks * spacing;
  return Math.max(cheapest, wanted, (market.bestBidTick ?? 0) + spacing);
};

/**
 * The desk's strategy: lend one tick better than the best rival while the rate still beats Blue by
 * the configured edge, and resell held loans to lenders who accept less.
 * @remarks Every buy draws on the same cash, so buys can add up to more than the desk holds. One
 * Midnight group caps them all at the shared budget.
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
    for (const market of view.markets) {
      const days = market.secondsToMaturity / DAY;
      if (days < config.minimumDays) continue;
      const marketRoom = view.equity * config.maximumMarketShare - market.position.value;
      const size = Math.min(room, marketRoom, config.maximumOffer);
      const buy = days > config.maximumDays ? undefined : lendTick(view, market, config);
      if (buy !== undefined) push(market, { tick: buy, makerBuys: true }, size / tickPrice(buy));
      if (market.position.units > 0) {
        const tick = resaleTick(view, market, config);
        push(market, { tick, makerBuys: false }, market.position.units);
      }
    }
    return quotes;
  };
