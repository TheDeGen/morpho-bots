import type { IMarket } from '@morpho-org/midnight-sdk';
import type { Address, Hex } from 'viem';

import { Offer, Payload, TickLib, Tree, type IMarketParams } from '@morpho-org/midnight-sdk';
import { getChainAddress } from '@morpho-org/morpho-ts';
import { zeroHash } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base, mainnet } from 'viem/chains';
import { afterEach, describe, expect, test, vi } from 'vitest';

import type { ReadClient } from '../../../src/infrastructure/provider/read-clients';

import { ConfigService } from '../../../src/config/config.service';
import { BootstrapAdapterError, BootstrapMempoolValidationError } from '../../../src/errors';
import {
  bootstrapBookOffers,
  bootstrapGroupRateBps,
  strategyBootstrapGroups,
} from '../../../src/infrastructure/bootstrap/bootstrap-groups.utils';
import { createBootstrapOffer } from '../../../src/infrastructure/bootstrap/bootstrap-offer.utils';
import {
  bootstrapLoanAssets,
  createProductionBootstrapAdapters,
  publishableBootstrapTree,
} from '../../../src/infrastructure/bootstrap/production-bootstrap';
import { holdingsOf } from '../../../src/infrastructure/kernel/quoter-holdings';
import { readMakerOfferGroups } from '../../../src/infrastructure/provider/offer-groups.utils';

const maker: Address = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A';
const marketId: Hex = `0x${'ab'.repeat(32)}`;
const secondMarketId: Hex = `0x${'12'.repeat(32)}`;
const groupId: Hex = `0x${'cd'.repeat(32)}`;
const collateral: Address = '0x1111111111111111111111111111111111111111';
const loanToken: Address = '0x2222222222222222222222222222222222222222';
const oracle: Address = '0x3333333333333333333333333333333333333333';
const ratifier: Address = '0x800B5F12A61B8198a5a6EfD794Cac6699B294d63';
const publicationMarket: IMarketParams = {
  chainId: 8453,
  midnight: maker,
  loanToken,
  collateralParams: [
    {
      token: collateral,
      lltv: 800_000_000_000_000_000n,
      liquidationCursor: 0n,
      oracle,
    },
  ],
  maturity: 54_000n,
  rcfThreshold: 0n,
  enterGate: '0x0000000000000000000000000000000000000000',
  liquidatorGate: '0x0000000000000000000000000000000000000000',
};

const group = (overrides: Record<string, unknown> = {}) => ({
  id: groupId,
  chain_id: 8453,
  consumed: '0',
  max_assets: '100',
  max_units: '0',
  offers: [
    {
      market_id: marketId,
      maker,
      buy: true,
      tick: 100,
      continuous_fee_cap: '0',
      market: { maturity: 2_000 },
    },
  ],
  ...overrides,
});

describe('bootstrapGroupRateBps', () => {
  test('annualizes the resting tick of a group whose market still has a remaining term', () => {
    expect(bootstrapGroupRateBps({ tick: 100n, maturity: 2_000n, observedTimestamp: 1_000n })).toBe(
      3_153_599_684_640_000n,
    );
  });

  test.each([
    ['matured', 1_000n],
    ['maturing exactly at the observed block', 2_000n],
  ])('projects a %s indexed group without persisted intent as a zero rate', (_label, maturity) => {
    expect(() => TickLib.tickToApr(100n, maturity - 2_000n)).toThrow();
    expect(bootstrapGroupRateBps({ tick: 100n, maturity, observedTimestamp: 2_000n })).toBe(0n);
  });
});

describe('createBootstrapOffer', () => {
  test('uses the current block time to prevent reuse of a consumed group', () => {
    const market = {
      params: publicationMarket,
      tickSpacing: 4,
      continuousFee: 0,
    };
    const offer = {
      marketId,
      assets: 100n,
      rateBps: 500n,
      referenceObservationId: 'hour:1',
    };

    const first = createBootstrapOffer({ offer, market, maker, ratifier, now: 1_000n });
    const second = createBootstrapOffer({ offer, market, maker, ratifier, now: 1_001n });

    expect(first.tick).toBe(second.tick);
    expect(first.start).toBe(1_000n);
    expect(second.start).toBe(1_001n);
    expect(first.group).not.toBe(second.group);
  });

  test("signs the market's continuous fee as its fee cap", () => {
    const created = createBootstrapOffer({
      offer: { marketId, assets: 100n, rateBps: 500n, referenceObservationId: 'hour:1' },
      market: { params: publicationMarket, tickSpacing: 4, continuousFee: 17 },
      maker,
      ratifier,
      now: 1_000n,
    });

    expect(created.continuousFeeCap).toBe(17n);
  });
});

describe('bootstrap group projections', () => {
  test('excludes durably owned sell-only groups from the loan-token cash reserve', async () => {
    const secondGroupId: Hex = `0x${'ef'.repeat(32)}`;
    const sellOnly = { ...group().offers[0], buy: false };
    const groups = await readMakerOfferGroups(
      { adapterError: BootstrapAdapterError, chainId: base.id, maker, requestTimeoutMs: 1_000 },
      {
        request: async () => ({
          data: [
            group({ max_assets: '125', offers: [] }),
            group({ id: secondGroupId, max_assets: '75', offers: [sellOnly] }),
          ],
          cursor: null,
        }),
      },
    );

    expect(strategyBootstrapGroups(groups, [groupId, secondGroupId])).toEqual([]);
  });

  test('reserves an offer by the cash its units can spend at its tick, never zero', () => {
    expect(bootstrapLoanAssets(1_000_000n, 5_000n)).toBe(999_703n);
    expect(bootstrapLoanAssets(1n, 5_000n)).toBe(1n);
    expect(bootstrapLoanAssets(1_000_000n, 0n)).toBe(1n);
  });

  test('flattens multi-market group projections without quadratic offer expansion', async () => {
    const offers = Array.from({ length: 1_000 }, (_, index) => ({
      ...group().offers[0],
      market_id: `0x${index.toString(16).padStart(64, '0')}`,
      tick: index,
      market: { maturity: 3_000 + index },
    }));
    const groups = await readMakerOfferGroups(
      { adapterError: BootstrapAdapterError, chainId: base.id, maker, requestTimeoutMs: 1_000 },
      { request: async () => ({ data: [group({ offers })], cursor: null }) },
    );

    expect(groups).toHaveLength(1_000);
    expect(bootstrapBookOffers(groups)).toHaveLength(1_000);
  });

  test('excludes fully consumed groups from the spread-book projection', async () => {
    const activeGroupId: Hex = `0x${'ef'.repeat(32)}`;
    const groups = await readMakerOfferGroups(
      { adapterError: BootstrapAdapterError, chainId: base.id, maker, requestTimeoutMs: 1_000 },
      {
        request: async () => ({
          data: [group({ consumed: '100' }), group({ id: activeGroupId, consumed: '99' })],
          cursor: null,
        }),
      },
    );

    expect(bootstrapBookOffers(groups).map((offer) => offer.groupId)).toEqual([activeGroupId]);
  });

  test('filters cleanup tombstones from the spread-book projection', async () => {
    const ignoredGroupId: Hex = `0x${'ef'.repeat(32)}`;
    const groups = await readMakerOfferGroups(
      { adapterError: BootstrapAdapterError, chainId: base.id, maker, requestTimeoutMs: 1_000 },
      {
        request: async () => ({
          data: [group(), group({ id: ignoredGroupId })],
          cursor: null,
        }),
      },
    );

    expect(bootstrapBookOffers(groups, [ignoredGroupId]).map((offer) => offer.groupId)).toEqual([
      groupId,
    ]);
  });

  test('derives ownership only from explicit durable group IDs', async () => {
    const unrelatedGroupId: Hex = `0x${'ef'.repeat(32)}`;
    const groups = await readMakerOfferGroups(
      { adapterError: BootstrapAdapterError, chainId: base.id, maker, requestTimeoutMs: 1_000 },
      {
        request: async () => ({
          data: [group(), group({ id: unrelatedGroupId })],
          cursor: null,
        }),
      },
    );

    expect(strategyBootstrapGroups(groups, [groupId]).map((value) => value.id)).toEqual([groupId]);
  });

  test('projects an explicitly owned shared group into every buy-offer market', async () => {
    const secondOffer = {
      ...group().offers[0],
      market_id: secondMarketId,
      tick: 200,
      market: { maturity: 3_000 },
    };
    const groups = await readMakerOfferGroups(
      { adapterError: BootstrapAdapterError, chainId: base.id, maker, requestTimeoutMs: 1_000 },
      {
        request: async () => ({
          data: [group({ offers: [...group().offers, secondOffer] })],
          cursor: null,
        }),
      },
    );

    expect(strategyBootstrapGroups(groups, [groupId])).toEqual([
      expect.objectContaining({
        id: groupId,
        marketId,
        tick: 100n,
        maturity: 2_000n,
        continuousFeeCap: 0n,
      }),
      expect.objectContaining({
        id: groupId,
        marketId: secondMarketId,
        tick: 200n,
        maturity: 3_000n,
      }),
    ]);
  });
});

const BASE_MIDNIGHT = getChainAddress(base.id, 'midnight');
const ECRECOVER = getChainAddress(base.id, 'ecrecoverRatifier');
const API_URL = 'https://api.example/v0/midnight';
const SIGNER_KEY: Hex = `0x${'11'.repeat(32)}`;
const maturity = 20_000n * 86_400n + 54_000n;
const now = maturity - 31_536_000n;
const baseMarket: IMarketParams = { ...publicationMarket, midnight: BASE_MIDNIGHT, maturity };

const bootstrapBuy = (overrides: Record<string, unknown> = {}) =>
  Offer.create({
    market: baseMarket,
    buy: true,
    maker,
    start: now,
    expiry: maturity,
    tick: 4_000n,
    ratifier: ECRECOVER,
    maxUnits: 1_000_000n,
    continuousFeeCap: 0n,
    ...overrides,
  });

const publishable = {
  offer: bootstrapBuy(),
  maker,
  chainId: base.id,
  clientChainId: base.id,
  loanAsset: loanToken,
  loanAssets: 1_000_000n,
  reservedLoanAssets: 0n,
  apiUrl: API_URL,
} as const;

/** Answers the Mempool API's validation, recording each payload it receives; any other request fails. */
const mempoolApi = (issues: readonly Record<string, unknown>[] = []) => {
  const payloads: Hex[] = [];
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.startsWith(`${API_URL}/mempool/validate`))
      throw new Error(`unexpected request ${url}`);
    const body = input instanceof Request ? await input.clone().text() : (init?.body as string);
    payloads.push((JSON.parse(body) as { payload: Hex }).payload);
    return Response.json({ data: { issues } });
  });
  return { fetch, payloads };
};

describe('publishableBootstrapTree', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('validates the unsigned one-offer tree and returns its group', async () => {
    const api = mempoolApi();

    const { tree, groupId } = await publishableBootstrapTree(publishable);

    expect(tree.root).toBe(Tree.create([publishable.offer]).root);
    expect(groupId).toBe(publishable.offer.group);
    expect(api.payloads).toHaveLength(1);
    const items = await Payload.decode(api.payloads[0]!);
    expect(items.map((item) => item.ratifierData)).toEqual(['0x']);
  });

  test.each([
    ['a sell', { offer: bootstrapBuy({ buy: false }) }],
    ['another maker', { maker: ratifier }],
    [
      "another chain's market",
      { offer: bootstrapBuy({ market: { ...baseMarket, chainId: mainnet.id } }) },
    ],
    ['another Midnight', { offer: bootstrapBuy({ market: { ...baseMarket, midnight: maker } }) }],
    ['another loan token', { loanAsset: collateral }],
    ['a non-canonical ratifier', { offer: bootstrapBuy({ ratifier: collateral }) }],
    ['a client on another chain', { clientChainId: mainnet.id }],
    ['a client with no chain', { clientChainId: undefined }],
    ['no loan assets to reserve', { loanAssets: 0n }],
    ['a negative reserve', { reservedLoanAssets: -1n }],
  ] as const)('refuses %s before asking the Mempool API', async (_, overrides) => {
    const api = mempoolApi();

    const error = await publishableBootstrapTree({ ...publishable, ...overrides }).catch(
      (value: unknown) => value,
    );

    expect(error).toBeInstanceOf(BootstrapAdapterError);
    expect(error).toMatchObject({ operation: 'mempool-validation' });
    expect(api.fetch).not.toHaveBeenCalled();
  });
});

describe('createProductionBootstrapAdapters', () => {
  const block = { number: 100n, hash: zeroHash, timestamp: now };
  const market = { params: baseMarket, tickSpacing: 1, continuousFee: 0 } as unknown as IMarket;
  const config = ConfigService.from({
    CHAIN_ID: '8453',
    RPC_URL: 'https://rpc.example',
    MAKER_PRIVATE_KEY: SIGNER_KEY,
    MAKER_ADDRESS: privateKeyToAccount(SIGNER_KEY).address,
    MIDNIGHT_ADDRESS: BASE_MIDNIGHT,
    LOAN_ASSET_ADDRESS: loanToken,
    RATIFIER_ADDRESS: ECRECOVER,
    MARKET_IDS: marketId,
    NATIVE_RESERVE_WEI: '10',
    MAX_FEE_GWEI: '100',
    MAX_TRANSACTION_SPEND_WEI: '100000000000000000',
    MAX_CONTINUOUS_FEE_CAP: '0',
    KERNEL_ENROLLMENT: 'enrolling',
    MAX_PUBLICATION_GAS: '5000000',
    MAX_PUBLICATION_DATA_BYTES: '65536',
    MAX_CANCELLATION_GAS: '100000',
    MAX_BATCH_CANCELLATION_GAS: '1000000',
    MAX_BATCH_CANCELLATION_DATA_BYTES: '65536',
    MORPHO_API_BASE_URL: 'https://api.example',
    BOOTSTRAP_MARKETS: JSON.stringify([
      {
        marketId,
        targetRate: { strategy: 'hardcoded', hardcodedRateBps: '500' },
        creditTarget: '3000',
        acceptanceAssets: '0',
        offerSize: '100',
        premiumBps: '0',
        maximumMarketExposure: '6000',
        maximumTotalExposure: '9000',
        minimumRateBps: '300',
        maximumRateBps: '2000',
        autoRefill: false,
      },
    ]),
  });
  const adapters = createProductionBootstrapAdapters(config, {
    reads: {
      readLatestBlock: async () => block,
      readMarket: async () => market,
      readGroups: async () => [],
      readBook: async () => [],
      readConsumed: async () => [],
      readPositions: async () => {
        throw new Error('unexpected position read');
      },
      readCash: async () => {
        throw new Error('unexpected cash read');
      },
    },
    client: { chain: base } as unknown as ReadClient,
  });
  const replacement = () =>
    adapters.prepareReplacement({
      marketId,
      block: Number(block.number),
      desiredOffer: {
        marketId,
        assets: 1_000_000n,
        rateBps: 500n,
        referenceObservationId: 'hour:1',
      },
      ownership: holdingsOf(undefined, [], { v0GroupIds: [] }),
    });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('prepares a publication the Mempool API accepted unsigned', async () => {
    const api = mempoolApi();

    const prepared = await replacement();

    expect(api.payloads).toHaveLength(1);
    const [item] = await Payload.decode(api.payloads[0]!);
    expect(item!.ratifierData).toBe('0x');
    expect(prepared.publication).toMatchObject({ groupId: item!.offer.group });
    expect(Tree.create(prepared.publication!.witness).offers.map((offer) => offer.group)).toEqual([
      item!.offer.group,
    ]);
  });

  test('prepares no publication when the Mempool API rejects the offer', async () => {
    const api = mempoolApi([{ rule: 'max_offers_per_tree' }]);

    const error = await replacement().catch((value: unknown) => value);

    expect(error).toBeInstanceOf(BootstrapMempoolValidationError);
    expect(error).toMatchObject({ issues: [{ rule: 'max_offers_per_tree' }] });
    expect(api.payloads).toHaveLength(1);
  });
});
