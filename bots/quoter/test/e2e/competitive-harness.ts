import type { Hex } from 'viem';

import { MAX_CONTINUOUS_FEE, OfferUtils } from '@morpho-org/midnight-sdk';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { vi } from 'vitest';

import type { AnvilHandle } from './anvil';
import type { RouterApiHandle } from './router-api';

import { ConfigService } from '../../src/config/config.service';
import { createWorldReads } from '../../src/infrastructure/engine/world-reads';
import { readLadderBookOffers } from '../../src/infrastructure/ladder/ladder-book.utils';
import { createReadClients } from '../../src/infrastructure/provider/read-clients';
import { createCompetitiveRates } from '../../src/infrastructure/reference/competitive-rates';
import { createReferenceRates } from '../../src/infrastructure/reference/reference-rates';
import { loadQuoterSigner } from '../../src/kernel';
import { startQuoterEngine } from '../../src/run';
import { startAnvil, stopAnvil } from './anvil';
import {
  ANVIL_DEFAULT_ACCOUNT,
  ANVIL_DEFAULT_PRIVATE_KEY,
  ECRECOVER_RATIFIER,
  MARKET,
  MARKET_ID,
  MIDNIGHT,
  NATIVE_RESERVE,
  USDC,
} from './constants';
import { setTokenBalance } from './fork-actions';
import { discardingJournal, WALL_CLOCK_LEAD_SECONDS, whileMining } from './kernel-harness';
import { startRouterApi, stopRouterApi } from './router-api';
import { setupMaker } from './setup-maker';

export const PINNED_FORK_TIMESTAMP = 1_784_589_348n;
const REFRESH_MS = 1_000;
export const CAPITAL = 1_000_000_000n;

/** How often the bot works out new prices: a quarter of an hour, the most often it may. */
export const REQUOTE_SECONDS = 900;

type Enrollment = 'enrolling' | 'enrolled';

/** The market the fork actions trade in, and one with the same terms that matures a month later. */
export const MARKETS = [
  { id: MARKET_ID, ...MARKET },
  {
    ...MARKET,
    id: '0x05959752fdeff325962b9d263edb421efc6e2186a49360dba6c32e86ebf6c84c' as Hex,
    maturity: 1_787_929_200,
  },
] as const;

const environment = (rpcUrl: string, apiBaseUrl: string, enrollment: Enrollment) => ({
  CHAIN_ID: '8453',
  RPC_URL: rpcUrl,
  MAKER_PRIVATE_KEY: ANVIL_DEFAULT_PRIVATE_KEY,
  MAKER_ADDRESS: ANVIL_DEFAULT_ACCOUNT.address,
  MIDNIGHT_ADDRESS: MIDNIGHT,
  LOAN_ASSET_ADDRESS: USDC,
  RATIFIER_ADDRESS: ECRECOVER_RATIFIER,
  MARKET_IDS: MARKETS.map((market) => market.id).join(','),
  NATIVE_RESERVE_WEI: String(NATIVE_RESERVE),
  // The limits `desk pilot` writes.
  MAX_FEE_GWEI: '1',
  MAX_TRANSACTION_SPEND_WEI: '2000000000000000',
  MAX_CONTINUOUS_FEE_CAP: String(MAX_CONTINUOUS_FEE),
  KERNEL_ENROLLMENT: enrollment,
  FINALITY: '1',
  MAX_PUBLICATION_GAS: '2000000',
  MAX_PUBLICATION_DATA_BYTES: '65536',
  MAX_CANCELLATION_GAS: '100000',
  MAX_BATCH_CANCELLATION_GAS: '1000000',
  MAX_BATCH_CANCELLATION_DATA_BYTES: '65536',
  MORPHO_API_BASE_URL: apiBaseUrl,
  REQUEST_TIMEOUT_MS: '30000',
  // The market holds repaid cash, for which the bot would redeem its credit before reselling it.
  REDEEM_WITHDRAWABLE: 'false',
  LADDER_MARKETS: JSON.stringify({
    targetRate: { strategy: 'competitive', requoteSeconds: String(REQUOTE_SECONDS) },
    quotePremiumBps: '0',
    spreadBps: '2',
    stepBps: '1',
    rungCount: '1',
    sizeSkewBps: '0',
    lowerRateBudgetAssets: String(CAPITAL),
    higherRateBudgetAssets: String(CAPITAL),
    targetMarketExposureAssets: '500000000',
    maximumTotalExposureAssets: String(CAPITAL),
    minimumOfferAssets: '1',
    groupMode: 'shared-rung',
    loopIntervalSeconds: '60',
    movementToleranceBps: '0',
    minimumRateBps: '1',
    maximumRateBps: '100000',
    sharedLendBudget: true,
    minimumEquityAssets: '950000000',
    markets: MARKETS.map((market) => ({
      marketId: market.id,
      sellOnlyFrom: `${new Date((market.maturity - 86_400) * 1_000).toISOString().slice(0, 19)}Z`,
    })),
  }),
});

/** Blue checkpoints, which the competitive strategy must do without. */
const unread = () => Promise.reject(new Error('The Blue reference was read'));

const maker = ANVIL_DEFAULT_ACCOUNT.address;

export type CompetitiveFork = Awaited<ReturnType<typeof startCompetitiveFork>>;

/** A pinned Base fork with a funded maker, its offer index, and a ledger directory of its own. */
export const startCompetitiveFork = async (port: number) => {
  const originalStateHome = process.env.XDG_STATE_HOME;
  const stateDirectory = await mkdtemp(join(tmpdir(), 'quoter-competitive-e2e-'));
  process.env.XDG_STATE_HOME = stateDirectory;
  const wallClock = PINNED_FORK_TIMESTAMP + WALL_CLOCK_LEAD_SECONDS;
  vi.setSystemTime(new Date(Number(wallClock) * 1_000));
  const fork = await startAnvil(port);
  await fork.client.setNextBlockTimestamp({ timestamp: PINNED_FORK_TIMESTAMP });
  await fork.client.mine({ blocks: 1 });
  await fork.client.setBlockTimestampInterval({ interval: 1 });
  const router = await startRouterApi(fork.rpcUrl, { others: [MARKETS[1]] });
  await fork.client.setCode({ address: maker, bytecode: '0x' });
  await setupMaker(fork);
  const stop = async () => {
    await Promise.all([stopAnvil(fork), stopRouterApi(router)]);
    vi.useRealTimers();
    if (originalStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = originalStateHome;
    await rm(stateDirectory, { recursive: true, force: true });
  };
  return {
    fork,
    router,
    stop,
    setCash: (amount: bigint) => setTokenBalance(fork, { token: USDC, account: maker, amount }),
    /** The bot's own offers, leaving out a rival's. */
    ownOffers: async () =>
      (await router.activeOffers())
        .map((item) => OfferUtils.toStruct({ offer: item.offer }))
        .filter((offer) => offer.maker.toLowerCase() === maker.toLowerCase()),
  };
};

const ratesFrom = (router: RouterApiHandle, feed: { isDown: boolean }) =>
  createCompetitiveRates({
    maker,
    requoteSeconds: REQUOTE_SECONDS,
    reader: {
      markets: async () => {
        if (feed.isDown) throw new Error('The API is down');
        return MARKETS.map(({ id, maturity }) => ({
          id,
          maturity,
          tickGranularity: 4,
          collaterals: [],
          listed: true,
          totalUnits: 1,
        }));
      },
      takes: async () => [],
      cash: async () => [],
      floating: async () => ({ floatingRate: 0.045, floatingAverage: 0.045 }),
      book: (marketIds) =>
        readLadderBookOffers({ baseUrl: router.baseUrl, marketIds, timeoutMs: 30_000 }),
      credit: async () => new Map(),
    },
  });

const engineFor = async (
  { fork, router }: { fork: AnvilHandle; router: RouterApiHandle },
  options: { enrollment: Enrollment; feed: { isDown: boolean } },
) => {
  const config = ConfigService.from(environment(fork.rpcUrl, router.baseUrl, options.enrollment));
  if (config.identity.readOnly) throw new TypeError('This test signs');
  const clients = createReadClients(config);
  return startQuoterEngine({
    config,
    clients,
    world: createWorldReads(config, clients.chain),
    journal: discardingJournal,
    strategies: { ladder: true, bootstrap: false },
    signer: await loadQuoterSigner(config.identity),
    references: createReferenceRates({
      targets: {
        ladder: new Map(config.ladder.map((item) => [item.marketId, item.targetRate])),
        bootstrap: new Map(),
      },
      reader: { readLatest: unread, readAtOrBefore: unread },
      lookbackSeconds: config.referenceLookbackSeconds,
      competitive: ratesFrom(router, options.feed),
    }),
  });
};

/** Starts the bot as the pilot runs it. Setting `feed.isDown` cuts off its rates. */
export const startCompetitiveBot = async (
  parts: CompetitiveFork,
  enrollment: Enrollment = 'enrolling',
) => {
  const feed = { isDown: false };
  const engine = await whileMining(parts.fork, engineFor(parts, { enrollment, feed }), {
    what: 'the kernel to start',
  });
  let halted: string | undefined;
  void engine.stopped.then((stop) => (halted = stop.halt ?? stop.reason));
  /** Waits until `reached` and at rest, re-reading the world at the pace a live run does. */
  const settled = async (reached: () => Promise<boolean>, what: string) => {
    const wait = async () => {
      while (!((await reached()) && engine.steady())) {
        if (halted !== undefined) throw new Error(`The bot stopped: ${halted}`);
        engine.refresh();
        await sleep(REFRESH_MS);
      }
    };
    await whileMining(parts.fork, wait(), { what });
  };
  const settledWith = (count: number) =>
    settled(
      async () => (await parts.ownOffers()).length === count,
      `${count} live offers of our own`,
    );
  return { engine, feed, settled, settledWith };
};
