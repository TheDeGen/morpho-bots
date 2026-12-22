import type { LoanMarket, PublicTake } from '@repo/fixed-income';
import type { Address } from 'viem';

import { CONFIGS, VENUE } from '@repo/fixed-income';

const HOUR = 3_600;
const DAY = 24 * HOUR;
const USDC = 1e6;
/** Shortest and longest time to maturity worth configuring a Market for, in days. */
const DAYS = { least: 4, most: CONFIGS.demand.maximumDays };
const MARKETS = 6;
const MIDNIGHT = '0xAdedD8ab6dE832766Fedf0FaC4992E5C4D3EA18A';
const ECRECOVER_RATIFIER = '0xd6e70365C8E8DDa9a4ca662C07bbE663b017755E';
/** Share of the starting capital that may be lost before the pilot stops. */
const LOSS_LIMIT = 0.05;

/**
 * The open Markets that saw the most public trading, busiest first, then any other one that `held`
 * says the maker has loans in: the quoter counts and resells only what it is configured for.
 */
export const pilotMarkets = <Market extends LoanMarket>(
  markets: readonly Market[],
  seen: { takes: readonly PublicTake[]; held: ReadonlyMap<string, number>; now: number },
): Market[] => {
  const { takes, held, now } = seen;
  const dollars = new Map<string, number>();
  for (const { market, units, price } of takes)
    dollars.set(market, (dollars.get(market) ?? 0) + units * price);
  const traded = (market: Market) => dollars.get(market.id) ?? 0;
  const [earliest, latest] = [now + DAYS.least * DAY, now + DAYS.most * DAY];
  const busiest = markets
    .filter(({ maturity }) => maturity >= earliest && maturity <= latest)
    .filter((market) => traded(market) > 0)
    .toSorted((left, right) => traded(right) - traded(left))
    .slice(0, MARKETS);
  const others = markets.filter(
    (market) =>
      (held.get(market.id) ?? 0) > 0 && market.maturity > now + HOUR && !busiest.includes(market),
  );
  return [...busiest, ...others];
};

const raw = (dollars: number) => `'${Math.round(dollars * USDC)}'`;
const utc = (time: number) => `${new Date(time * 1000).toISOString().slice(0, 19)}Z`;

/**
 * The quoter's configuration for a pilot with `capital` USDC, without its two secrets: the RPC URL
 * and the key.
 */
export const pilotConfig = (
  markets: readonly LoanMarket[],
  { maker, capital }: { maker: Address; capital: number },
) => `# Written by \`desk pilot\`. The quoter reads RPC_URL and MAKER_PRIVATE_KEY from its environment.
chain:
  id: ${VENUE.chainId}

identity:
  makerAddress: '${maker}'
  keyStorageMethod: private-key

contracts:
  midnightAddress: '${MIDNIGHT}'
  loanAssetAddress: '${VENUE.loanToken}'
  ratifierAddress: '${ECRECOVER_RATIFIER}'

apis:
  morphoBaseUrl: 'https://api.morpho.org'

markets:
  allowlist:
${markets.map(({ id }) => `    - '${id}'`).join('\n')}

setup:
  nativeReserveWei: '500000000000000'
  maxFeeGwei: 1
  maxTransactionSpendWei: '2000000000000000'
  maxPublicationGas: 2000000
  maxPublicationDataBytes: 65536
  maxCancellationGas: 100000
  maxBatchCancellationGas: 1000000
  maxBatchCancellationDataBytes: 65536
  # Change to \`enrolled\` after the first start that signs.
  kernelEnrollment: enrolling
  finality: safe
  requestTimeoutMs: 20000

redeemWithdrawable: true

ladder:
  targetRate:
    strategy: competitive
    requoteSeconds: '14400'
  sharedLendBudget: true
  # The most the pilot may have lent and on offer, and what it must stay worth.
  maximumTotalExposureAssets: ${raw(capital)}
  minimumEquityAssets: ${raw(capital * (1 - LOSS_LIMIT))}
  targetMarketExposureAssets: ${raw(capital * CONFIGS.demand.maximumMarketShare)}
  higherRateBudgetAssets: ${raw(capital)}
  lowerRateBudgetAssets: ${raw(capital)}
  minimumOfferAssets: ${raw(CONFIGS.demand.minimumOffer)}
  groupMode: shared-rung
  rungCount: '1'
  spreadBps: '2'
  stepBps: '1'
  sizeSkewBps: '0'
  quotePremiumBps: '0'
  movementToleranceBps: '0'
  minimumRateBps: '10'
  maximumRateBps: '5000'
  loopIntervalSeconds: '60'
  markets:
${markets
  .map(
    ({ id, maturity }) =>
      `    - marketId: '${id}'\n      sellOnlyFrom: '${utc(maturity - CONFIGS.demand.minimumDays * DAY)}'`,
  )
  .join('\n')}
`;
