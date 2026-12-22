import { MathLib } from '@morpho-org/morpho-ts';

import type { LadderMarketState } from './ladder';

import { MATURITY_PREMIUM_YEAR_SECONDS as YEAR_SECONDS } from './maturity-premium';

const BPS = 10_000n;

/** One market a desk holds credit in, with the rate its credit is valued at when it has one. */
export type EquityMember = Readonly<{ market: LadderMarketState; rateBps?: bigint }>;

/** Credit at its price for a simple rate to maturity, or at face with no rate or no time left. */
const creditValue = ({ market, rateBps }: EquityMember) => {
  const credit = market.creditAssets ?? 0n;
  const { maturityTimestamp, observedTimestamp } = market;
  if (rateBps === undefined || maturityTimestamp === undefined || observedTimestamp === undefined)
    return credit;
  const seconds = maturityTimestamp - observedTimestamp;
  if (seconds <= 0n) return credit;
  const interest = MathLib.mulDivUp(rateBps, seconds * MathLib.WAD, BPS * YEAR_SECONDS);
  return (credit * MathLib.WAD) / (MathLib.WAD + interest);
};

/**
 * What a desk is worth in raw loan assets: its cash, its supply parked in Blue, and its credit.
 * @param members - Every market of the desk, read at one block.
 * @returns The total; cash and parked supply belong to the maker, so they count once.
 * @remarks Pure. Cash an AWS signer holds is not in it.
 */
export const deskEquityAssets = (members: readonly EquityMember[]) => {
  const [first] = members;
  if (first === undefined) return 0n;
  const cash = (first.market.cashBalanceAssets ?? 0n) + (first.market.parkedAssets ?? 0n);
  return members.reduce((total, member) => total + creditValue(member), cash);
};
