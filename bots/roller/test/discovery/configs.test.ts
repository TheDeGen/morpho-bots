import type { Address, Hex } from 'viem';

import { getAddress, maxUint256 } from 'viem';
import { base } from 'viem/chains';
import { describe, expect, it } from 'vitest';

import type { RollingConfig } from '../../src/discovery/configs';
import type { SetConfigEvent } from './fake-rpc';

import { configIdOf, createConfigsClient, readConfigs } from '../../src/discovery/configs';
import { BLUE_ID, MIDNIGHT_ID, ROLLING, rollingConfig } from '../fixtures';
import { createFakeNode, setConfigLog } from './fake-rpc';

const OTHER_ROLLING = getAddress('0xcc1633bc00000000000000000000000000000001');
const OTHER_BLUE_ID: Hex = '0x00000000000000000000000000000000000000000000000000000000000000b2';
const ALICE = getAddress('0x7d33e3565381147a60985107965c88a54fb658ab');
const BOB = getAddress('0x88f6337b0680c3bbb377100ab9dd08443757837b');

const FROM_BLOCK = 50_830_304;
const TIP = 50_900_000;
const FINALIZED = TIP - 3_000;

const CONFIG = rollingConfig({ start: 1_795_770_000n });

const event = (overrides: Partial<SetConfigEvent>): SetConfigEvent => ({
  deployment: ROLLING,
  user: ALICE,
  config: CONFIG,
  enabled: true,
  block: FROM_BLOCK + 1_000,
  ...overrides,
});

const setup = (events: readonly SetConfigEvent[], overrides: { tip?: number } = {}) => {
  const fake = createFakeNode({
    tip: overrides.tip ?? TIP,
    finalized: FINALIZED,
    logs: events.map(setConfigLog),
  });
  const client = createConfigsClient({ chain: base, transport: fake.transport });
  const read = (
    head = fake.headAt(TIP),
    deployments: Address[] = [ROLLING],
    borrowers?: readonly Address[],
  ) =>
    readConfigs(client, {
      deployments: deployments.map((address) => ({ address, fromBlock: BigInt(FROM_BLOCK) })),
      blueMarkets: [BLUE_ID],
      borrowers,
      head,
    });
  return { ...fake, read };
};

const usersOf = (read: Awaited<ReturnType<ReturnType<typeof setup>['read']>>) =>
  read.coverage === 'complete'
    ? read.configs.map(({ deployment, user, configId }) => ({ deployment, user, configId }))
    : read;

describe('configIdOf', () => {
  it('hashes a real Base config to the configId its Roll event carried', () => {
    // SetConfig 0x80700201…0204 and Roll 0xd45669a5…2d83 on BlueFallbackRolling 0x7bfa…831f.
    const config: RollingConfig = {
      midnightId: '0x0ff32a563814a0e5822441b77c1b463da99f095d686cb09b637d5d80418cffed',
      blueId: BLUE_ID,
      start: 1_790_108_382n,
      end: 1_793_372_400n,
      incentiveAtStart: 0n,
      incentiveAtEnd: 0n,
      minRollableAssets: maxUint256,
    };
    expect(configIdOf(config)).toBe(
      '0xf5d8a84d436e1ab7f57137d13f326f42c01e369c9c7827341b8748a3750a88df',
    );
  });
});

describe('readConfigs', () => {
  it('keeps the latest enabled per config, in chain order whatever order the node returns', async () => {
    const bobConfig = { ...CONFIG, start: CONFIG.start - 3_600n };
    const { read, headAt } = setup([
      event({ enabled: true, block: FROM_BLOCK + 3_000, logIndex: 2 }),
      event({ enabled: false, block: FROM_BLOCK + 3_000, logIndex: 1 }),
      event({ enabled: true, block: FROM_BLOCK + 1_000 }),
      event({ user: BOB, config: bobConfig, enabled: true, block: FROM_BLOCK + 1_000 }),
      event({ user: BOB, config: bobConfig, enabled: false, block: FROM_BLOCK + 2_000 }),
    ]);

    const result = await read();

    expect(result).toStrictEqual({
      coverage: 'complete',
      configs: [{ deployment: ROLLING, user: ALICE, configId: configIdOf(CONFIG), config: CONFIG }],
      markets: [MIDNIGHT_ID],
      events: 5,
      basis: { block: TIP, blockHash: headAt(TIP).hash },
    });
  });

  it('reads no logs from a deployment created after the head it reads to', async () => {
    const fake = createFakeNode({
      tip: TIP,
      finalized: FINALIZED,
      logs: [setConfigLog(event({}))],
    });
    const client = createConfigsClient({ chain: base, transport: fake.transport });
    const result = await readConfigs(client, {
      deployments: [
        { address: ROLLING, fromBlock: BigInt(FROM_BLOCK) },
        { address: OTHER_ROLLING, fromBlock: BigInt(TIP + 1) },
      ],
      blueMarkets: [BLUE_ID],
      borrowers: undefined,
      head: fake.headAt(TIP),
    });
    expect(usersOf(result)).toStrictEqual([
      { deployment: ROLLING, user: ALICE, configId: configIdOf(CONFIG) },
    ]);
  });

  it('keeps a market every config of which has since been disabled, and none only ever disabled', async () => {
    const earlier: Hex = '0x00000000000000000000000000000000000000000000000000000000000000a1';
    const never: Hex = '0x00000000000000000000000000000000000000000000000000000000000000a2';
    const { read } = setup([
      event({ config: { ...CONFIG, midnightId: earlier }, block: FROM_BLOCK + 1_000 }),
      event({
        config: { ...CONFIG, midnightId: earlier },
        enabled: false,
        block: FROM_BLOCK + 2_000,
      }),
      event({
        config: { ...CONFIG, midnightId: never },
        enabled: false,
        block: FROM_BLOCK + 2_000,
      }),
    ]);

    const result = await read();

    expect(result.coverage === 'complete' && result.configs).toStrictEqual([]);
    expect(result.coverage === 'complete' && result.markets).toStrictEqual([earlier]);
  });

  it('drops a config whose last event in a block disabled it', async () => {
    const { read } = setup([
      event({ enabled: true, block: FROM_BLOCK + 2_000, transactionIndex: 4, logIndex: 9 }),
      event({ enabled: false, block: FROM_BLOCK + 2_000, transactionIndex: 5, logIndex: 10 }),
    ]);

    expect(usersOf(await read())).toStrictEqual([]);
  });

  it('treats the same config on two deployments as two authorizations', async () => {
    const { read } = setup([
      event({ deployment: ROLLING }),
      event({ deployment: OTHER_ROLLING }),
      event({ deployment: OTHER_ROLLING, enabled: false, block: FROM_BLOCK + 2_000 }),
      event({ deployment: OTHER_ROLLING, enabled: true, block: FROM_BLOCK + 3_000 }),
    ]);

    expect(usersOf(await read(undefined, [ROLLING, OTHER_ROLLING]))).toStrictEqual([
      { deployment: ROLLING, user: ALICE, configId: configIdOf(CONFIG) },
      { deployment: OTHER_ROLLING, user: ALICE, configId: configIdOf(CONFIG) },
    ]);
  });

  it('leaves out configs into an unconfigured Blue Market and unconfigured deployments', async () => {
    const { read } = setup([
      event({ config: { ...CONFIG, blueId: OTHER_BLUE_ID } }),
      event({ user: BOB, deployment: OTHER_ROLLING }),
    ]);

    expect(usersOf(await read())).toStrictEqual([]);
  });

  it('reads only the listed borrowers, with the markets they enabled and their events', async () => {
    const bobMarket: Hex = '0x00000000000000000000000000000000000000000000000000000000000000b0';
    const { read, headAt } = setup([
      event({}),
      event({ user: BOB, config: { ...CONFIG, midnightId: bobMarket } }),
      event({ user: BOB, enabled: false, block: FROM_BLOCK + 2_000 }),
    ]);

    expect(await read(undefined, undefined, [ALICE])).toStrictEqual({
      coverage: 'complete',
      configs: [{ deployment: ROLLING, user: ALICE, configId: configIdOf(CONFIG), config: CONFIG }],
      markets: [MIDNIGHT_ID],
      events: 1,
      basis: { block: TIP, blockHash: headAt(TIP).hash },
    });
  });

  it('fails when the anchor head is no longer canonical once the scan lands', async () => {
    const { read, headAt, node } = setup([event({})]);
    const head = headAt(TIP);
    node.fork = 1;

    expect(await read(head)).toStrictEqual({ coverage: 'failed', reason: 'reorg' });
  });

  it('fails, rather than returning the other chunks, when one chunk fails', async () => {
    const { read, node } = setup([event({}), event({ user: BOB, block: TIP - 10 })]);
    node.failLogsAt = TIP - 10;

    const result = await read();

    expect(result.coverage).toBe('failed');
    expect(result.coverage === 'failed' && result.reason).toBe('scan');
  });

  it('fails when the node is behind the anchor head', async () => {
    const { read, headAt, node } = setup([event({})]);
    const head = headAt(TIP);
    node.tip = TIP - 5;

    expect(await read(head)).toStrictEqual({ coverage: 'failed', reason: 'behind' });
  });

  it('fails when finality lags past what the cache refetches', async () => {
    const { read, node } = setup([event({})]);
    node.finalized = TIP - 20_000;

    expect(await read()).toStrictEqual({ coverage: 'failed', reason: 'finality_lag' });
  });

  it('refetches the unfinalized tail on the next scan, so a reorged-out config disappears', async () => {
    const { read, headAt, node } = setup([event({}), event({ user: BOB, block: TIP - 10 })]);
    expect(usersOf(await read())).toHaveLength(2);

    node.fork = 1;
    node.logs = node.logs.slice(0, 1);
    node.tip = TIP + 5;

    expect(usersOf(await read(headAt(TIP + 5)))).toStrictEqual([
      { deployment: ROLLING, user: ALICE, configId: configIdOf(CONFIG) },
    ]);
  });
});
