import { TickLib } from '@morpho-org/midnight-sdk';

/** Seconds in the 365-day year Midnight's simple rates are quoted over. */
export const YEAR = 31_536_000;
const WAD = 1e18;
const MAX_TICK = 6_744;

/** Price of one unit that pays 1 at maturity, at a simple annual `rate`. */
export const priceAt = (rate: number, secondsToMaturity: number) =>
  1 / (1 + (rate * secondsToMaturity) / YEAR);

/** Simple annual rate a `price` earns to maturity. */
export const rateAt = (price: number, secondsToMaturity: number) =>
  ((1 / price - 1) * YEAR) / secondsToMaturity;

const tickPrices = Array.from(
  { length: MAX_TICK + 1 },
  (_, tick) => Number(TickLib.tickToPrice(BigInt(tick))) / WAD,
);

/** Unit price at a Midnight tick. */
export const tickPrice = (tick: number) => {
  const price = tickPrices[tick];
  if (price === undefined) throw new RangeError(`tick out of range: ${tick}`);
  return price;
};

/** The nearest tick inside Midnight's range. */
export const clampTick = (tick: number) => Math.min(MAX_TICK, Math.max(0, tick));

/** Absorbs floating-point error, far below the protocol's own 1e-6 price step. */
const PRICE_EPSILON = 1e-10;

const firstTickAtLeast = (price: number, spacing: number) => {
  let low = 0;
  let high = Math.floor(MAX_TICK / spacing);
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (tickPrice(middle * spacing) >= price) high = middle;
    else low = middle + 1;
  }
  return low * spacing;
};

/**
 * The aligned tick nearest `price` that is no worse for the maker: at or below it for a buy, at or
 * above it for a sell.
 */
export const makerTick = (price: number, makerBuys: boolean, spacing: number) => {
  if (!makerBuys) return firstTickAtLeast(price - PRICE_EPSILON, spacing);
  const above = firstTickAtLeast(price + PRICE_EPSILON, spacing);
  return tickPrice(above) <= price + PRICE_EPSILON ? above : Math.max(0, above - spacing);
};

/** The tick at which an offer that holds a constant rate can be taken now. */
export const rateTick = (
  offer: { rate: number; makerBuys: boolean },
  secondsToMaturity: number,
  spacing: number,
) => makerTick(priceAt(offer.rate, secondsToMaturity), offer.makerBuys, spacing);

/**
 * The rate that keeps an offer at `tick` for longest: halfway into the tick, on the maker's side,
 * so small time decay doesn't move it.
 */
export const holdingRate = (
  offer: { tick: number; makerBuys: boolean },
  secondsToMaturity: number,
  spacing: number,
) => {
  const next = tickPrice(offer.makerBuys ? offer.tick + spacing : offer.tick - spacing);
  return rateAt((tickPrice(offer.tick) + next) / 2, secondsToMaturity);
};
