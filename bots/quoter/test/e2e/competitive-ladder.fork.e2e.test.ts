import type { Hex } from 'viem';

import { MAX_CONTINUOUS_FEE, OfferUtils } from '@morpho-org/midnight-sdk';
import { makerTick, priceAt } from '@repo/fixed-income';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';

import type { AnvilHandle } from './anvil';
import type { RouterApiHandle } from './router-api';

import { ConfigService } from '../../src/config/config.service';
import { createWorldReads } from '../../src/infrastructure/engine/world-reads';
import { readLadderBookOffers } from '../../src/infrastructure/ladder/ladder-book.utils';
import { createReadClients } from '../../src/infrastructure/provider/read-clients';
import { createCompetitiveRates } from '../../src/infrastructure/reference/competitive-rates';
import { createReferenceRates } from '../../src/infrastructure/reference/reference-rates';
import { loadQuoterSigner } from '../../src/kernel';
import { startQuoterEngine, type QuoterEngine } from '../../src/run';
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
import { publishMakerSell, setTokenBalance, takeMakerLend } from './fork-actions';
import {
  discardingJournal,
  followHead,
  WALL_CLOCK_LEAD_SECONDS,
  whileMining,
} from './kernel-harness';
import { startRouterApi, stopRouterApi } from './router-api';
import { setupMaker } from './setup-maker';

const PINNED_FORK_TIMESTAMP = 1_784_589_348n;
/** A rival resells at 3%. */
const RIVAL_SELL_TICK = BigInt(
  makerTick(priceAt(0.03, MARKET.maturity - Number(PINNED_FORK_TIMESTAMP)), false, 4),
);
const REFRESH_MS = 1_000;
const CAPITAL = 1_000_000_000n;
const LENT = 200_000_000n;
const LENT_AGAIN = 190_000_000n;

/** The market the fork actions trade in, and one with the same terms that matures a month later. */
const MARKETS = [
  { id: MARKET_ID, ...MARKET },
  {
    ...MARKET,
    id: '0x05959752fdeff325962b9d263edb421efc6e2186a49360dba6c32e86ebf6c84c' as Hex,
    maturity: 1_787_929_200,
  },
] as const;

const environment = (rpcUrl: string, apiBaseUrl: string) => ({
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
  KERNEL_ENROLLMENT: 'enrolling',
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
    targetRate: { strategy: 'competitive', requoteSeconds: '14400' },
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

describe('a competitive ladder on a pinned Base fork', () => {
  let anvil: AnvilHandle | undefined;
  let api: RouterApiHandle | undefined;
  let engine: QuoterEngine | undefined;
  let stateDirectory: string | undefined;
  const originalStateHome = process.env.XDG_STATE_HOME;

  beforeAll(async () => {
    stateDirectory = await mkdtemp(join(tmpdir(), 'quoter-competitive-e2e-'));
    process.env.XDG_STATE_HOME = stateDirectory;
    const wallClock = PINNED_FORK_TIMESTAMP + WALL_CLOCK_LEAD_SECONDS;
    vi.setSystemTime(new Date(Number(wallClock) * 1_000));
    anvil = await startAnvil(8558);
    await anvil.client.setNextBlockTimestamp({ timestamp: PINNED_FORK_TIMESTAMP });
    await anvil.client.mine({ blocks: 1 });
    await anvil.client.setBlockTimestampInterval({ interval: 1 });
    api = await startRouterApi(anvil.rpcUrl, { others: [MARKETS[1]] });
    await anvil.client.setCode({ address: ANVIL_DEFAULT_ACCOUNT.address, bytecode: '0x' });
    await setupMaker(anvil);
  }, 60_000);

  afterAll(async () => {
    await engine?.abandon();
    await Promise.all([stopAnvil(anvil), stopRouterApi(api)]);
    vi.useRealTimers();
    if (originalStateHome === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = originalStateHome;
    if (stateDirectory) await rm(stateDirectory, { recursive: true, force: true });
  });

  test('lends, resells what it lent, and withdraws everything once it is worth too little', async () => {
    if (!anvil || !api) throw new TypeError('The fork did not start');
    const [fork, router] = [anvil, api];
    const maker = ANVIL_DEFAULT_ACCOUNT.address;
    const setCash = (amount: bigint) =>
      setTokenBalance(fork, { token: USDC, account: maker, amount });
    /** The bot's own offers, leaving out the rival's one. */
    const ownOffers = async () =>
      (await router.activeOffers())
        .map((item) => OfferUtils.toStruct({ offer: item.offer }))
        .filter((offer) => offer.maker.toLowerCase() === maker.toLowerCase());

    await setCash(CAPITAL);
    expect((await publishMakerSell(fork, router, RIVAL_SELL_TICK)).status).toBe('success');

    const config = ConfigService.from(environment(fork.rpcUrl, router.baseUrl));
    if (config.identity.readOnly) throw new TypeError('This test signs');
    const clients = createReadClients(config);
    const running = await whileMining(
      fork,
      startQuoterEngine({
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
          competitive: createCompetitiveRates({
            maker,
            requoteSeconds: 14_400,
            reader: {
              markets: async () =>
                MARKETS.map(({ id, maturity }) => ({
                  id,
                  maturity,
                  tickGranularity: 4,
                  collaterals: [],
                  listed: true,
                  totalUnits: 1,
                })),
              takes: async () => [],
              cash: async () => [],
              floating: async () => ({ floatingRate: 0.045, floatingAverage: 0.045 }),
              book: (marketIds) =>
                readLadderBookOffers({ baseUrl: router.baseUrl, marketIds, timeoutMs: 30_000 }),
              credit: async () => new Map(),
            },
          }),
        }),
      }),
      { what: 'the kernel to start' },
    );
    engine = running;
    let halted: string | undefined;
    void running.stopped.then((stop) => (halted = stop.halt ?? stop.reason));
    /** Waits until `reached` and at rest, re-reading the world at the pace a live run does. */
    const settled = async (reached: () => Promise<boolean>, what: string) => {
      const wait = async () => {
        while (!((await reached()) && running.steady())) {
          if (halted !== undefined) throw new Error(`The bot stopped: ${halted}`);
          running.refresh();
          await sleep(REFRESH_MS);
        }
      };
      await whileMining(fork, wait(), { what });
    };
    const settledWith = (count: number) =>
      settled(async () => (await ownOffers()).length === count, `${count} live offers of our own`);

    await settledWith(2);
    const lends = await ownOffers();
    const lend = lends.find((offer) => offer.market.maturity === BigInt(MARKET.maturity));
    expect(lends.every((offer) => offer.buy && offer.group === lend!.group)).toBe(true);
    expect(lend!.maxUnits).toBeGreaterThan(490_000_000n);

    await takeMakerLend(fork, router, LENT);
    await followHead(fork);
    await settledWith(3);
    const offers = await ownOffers();
    const resale = offers.find((offer) => !offer.buy)!;
    expect(resale.reduceOnly).toBe(true);
    expect(resale.tick).toBeGreaterThan(lend!.tick);
    expect(resale.tick).toBeLessThan(RIVAL_SELL_TICK);
    expect(offers.find((offer) => offer.buy)!.group).toBe(lend!.group);

    // Too little room is left here, so the other market refills without it.
    await takeMakerLend(fork, router, LENT_AGAIN);
    await followHead(fork);
    const refilled = async () => {
      const buys = (await ownOffers()).filter((offer) => offer.buy);
      return buys.length === 1 && buys[0]!.group !== lend!.group;
    };
    await settled(refilled, 'the other market to refill');
    const [buy] = (await ownOffers()).filter((offer) => offer.buy);
    expect(buy!.market.maturity).toBe(BigInt(MARKETS[1].maturity));
    expect(buy!.maxUnits).toBeGreaterThan(490_000_000n);

    await setCash(CAPITAL - LENT - LENT_AGAIN - 100_000_000n);
    await fork.client.mine({ blocks: 1 });
    await followHead(fork);
    running.refresh();
    const stopped = await whileMining(fork, running.stopped, { what: 'the floor to stop it' });
    expect(stopped.halt).toContain('equity-below-minimum');
    expect(await ownOffers()).toHaveLength(0);
    expect(await router.activeOffers()).toHaveLength(1);
  }, 300_000);
});
