import type { LoanMarket, MarketRecord, PublicTake } from '@repo/fixed-income';
import type { Address } from 'viem';

import { CONFIGS, VENUE } from '@repo/fixed-income';
import { getAddress } from 'viem';

import { DeskUsageError } from '../errors';

const HOUR = 3_600;
const DAY = 24 * HOUR;
const USDC = 1e6;
/** Shortest and longest time to maturity worth configuring a Market for, in days. */
const DAYS = { least: 4, most: CONFIGS.demand.maximumDays };
const MARKETS = 6;
/** What may back the pilot's loans: no other token's price or oracle is worth trusting unattended. */
const COLLATERALS: ReadonlySet<Address> = new Set([
  VENUE.loanToken,
  /** cbBTC and WETH. */
  getAddress('0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf'),
  getAddress('0x4200000000000000000000000000000000000006'),
]);
/** Units that rounding leaves behind, too few to matter. */
const DUST = 0.01;
const MIDNIGHT = '0xAdedD8ab6dE832766Fedf0FaC4992E5C4D3EA18A';
const ECRECOVER_RATIFIER = '0xd6e70365C8E8DDa9a4ca662C07bbE663b017755E';
/** Share of the starting capital that may be lost before the pilot stops. */
const LOSS_LIMIT = 0.05;

/** The Markets a pilot lends in, and those in which it only sells the loans it still has. */
type PilotMarkets<Market extends LoanMarket = LoanMarket> = {
  lending: readonly Market[];
  reselling: readonly Market[];
};

/**
 * The Markets a pilot should trade: the listed ones backed by BTC or ETH that saw the most public
 * trading, busiest first, then any other in which `held` says the maker has loans, since the quoter
 * counts and resells only what it is configured for.
 * @throws DeskUsageError while the maker still holds a loan that matured, which only the running
 * configuration redeems.
 */
export const pilotMarkets = (
  markets: readonly MarketRecord[],
  seen: {
    takes: readonly PublicTake[];
    held: ReadonlyMap<string, number>;
    /** Markets that lost money to bad debt before, where the quoter refuses to start. */
    damaged: ReadonlySet<string>;
    now: number;
  },
): PilotMarkets<MarketRecord> => {
  const { takes, held, damaged, now } = seen;
  const holds = ({ id }: MarketRecord) => (held.get(id) ?? 0) > DUST;
  const due = markets.filter((market) => holds(market) && market.maturity <= now + HOUR);
  if (due.length > 0)
    throw new DeskUsageError(
      `loans in ${due.map(({ id }) => id).join(', ')} have matured or are about to. Keep the pilot running with its old configuration until it has redeemed them`,
    );
  const dollars = new Map<string, number>();
  for (const { market, units, price } of takes)
    dollars.set(market, (dollars.get(market) ?? 0) + units * price);
  const traded = (market: MarketRecord) => dollars.get(market.id) ?? 0;
  const [earliest, latest] = [now + DAYS.least * DAY, now + DAYS.most * DAY];
  const busiest = markets
    .filter(({ maturity }) => maturity >= earliest && maturity <= latest)
    .filter((market) => market.listed && !damaged.has(market.id) && traded(market) > 0)
    .filter(({ collaterals }) => collaterals.every((token) => COLLATERALS.has(token)))
    .toSorted((left, right) => traded(right) - traded(left))
    .slice(0, MARKETS);
  const reselling = markets.filter((market) => holds(market) && !busiest.includes(market));
  return { lending: busiest, reselling };
};

const raw = (dollars: number) => `'${Math.round(dollars * USDC)}'`;
const utc = (time: number) => `${new Date(time * 1000).toISOString().slice(0, 19)}Z`;

/**
 * The quoter's configuration for a pilot with `capital` USDC, without its two secrets: the RPC URL
 * and the key.
 */
export const pilotConfig = (
  { lending, reselling }: PilotMarkets,
  { maker, capital, now }: { maker: Address; capital: number; now: number },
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
${[...lending, ...reselling].map(({ id }) => `    - '${id}'`).join('\n')}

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
${[
  ...lending.map(({ id, maturity }) => ({
    id,
    from: maturity - CONFIGS.demand.minimumDays * DAY,
  })),
  ...reselling.map(({ id }) => ({ id, from: now })),
]
  .map(({ id, from }) => `    - marketId: '${id}'\n      sellOnlyFrom: '${utc(from)}'`)
  .join('\n')}
`;
