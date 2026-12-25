import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import type { CompetitiveFork } from './competitive-harness';

import {
  CAPITAL,
  REQUOTE_SECONDS,
  startCompetitiveBot,
  startCompetitiveFork,
} from './competitive-harness';
import { takeMakerLend } from './fork-actions';
import { followHead, whileMining } from './kernel-harness';

const LENT = 200_000_000n;
const HOUR = 3_600;
/** When offers that nothing renewed must have ended. */
const OFFER_LIFE = REQUOTE_SECONDS + 2 * HOUR;

describe('a competitive ladder when things go wrong', () => {
  let parts: CompetitiveFork;
  let abandon: (() => Promise<void>) | undefined;

  const start = async (enrollment?: 'enrolled') => {
    const bot = await startCompetitiveBot(parts, enrollment);
    abandon = bot.engine.abandon;
    return bot;
  };
  const pass = async (seconds: number) => {
    const { client } = parts.fork;
    const { timestamp } = await client.getBlock();
    await client.setNextBlockTimestamp({ timestamp: timestamp + BigInt(seconds) });
    await client.mine({ blocks: 1 });
    await followHead(parts.fork);
  };
  const groups = async () => new Set((await parts.ownOffers()).map((offer) => offer.group));

  beforeEach(async () => {
    parts = await startCompetitiveFork(8559);
    await parts.setCash(CAPITAL);
  }, 60_000);

  afterEach(async () => {
    await abandon?.();
    abandon = undefined;
    await parts.stop();
  });

  test('withdraws every offer when asked to stop', async () => {
    const { engine, settledWith } = await start();
    await settledWith(2);
    engine.stop();
    const stopped = await whileMining(parts.fork, engine.stopped, { what: 'a clean stop' });
    expect(stopped.halt).toBeUndefined();
    expect(await parts.ownOffers()).toHaveLength(0);
  }, 200_000);

  test('carries on after a crash, reselling what was lent while it was down', async () => {
    const { engine, settledWith } = await start();
    await settledWith(2);
    const before = await groups();
    await engine.abandon();
    await takeMakerLend(parts.fork, parts.router, LENT);
    await followHead(parts.fork);

    const resumed = await start('enrolled');
    await resumed.settledWith(3);
    const offers = await parts.ownOffers();
    expect(offers.filter((offer) => !offer.buy).map((offer) => offer.reduceOnly)).toEqual([true]);
    expect(offers.some((offer) => before.has(offer.group))).toBe(false);
  }, 200_000);

  test('leaves offers that end by themselves when it dies for good', async () => {
    const { engine, settledWith } = await start();
    await settledWith(2);
    const { timestamp } = await parts.fork.client.getBlock();
    await engine.abandon();
    for (const { expiry } of await parts.ownOffers())
      expect(expiry).toBeLessThanOrEqual(timestamp + BigInt(OFFER_LIFE));
    await pass(OFFER_LIFE);
    await expect(takeMakerLend(parts.fork, parts.router, LENT)).rejects.toThrow();
  }, 200_000);

  test('renews its offers with each new reading, long before they end', async () => {
    const { settled, settledWith } = await start();
    await settledWith(2);
    const [first] = await parts.ownOffers();
    await pass(REQUOTE_SECONDS);
    const renewed = async () => {
      const offers = await parts.ownOffers();
      return offers.length === 2 && offers.every((offer) => offer.group !== first!.group);
    };
    await settled(renewed, 'its offers to be renewed');
    for (const { expiry } of await parts.ownOffers())
      expect(expiry).toBeGreaterThanOrEqual(first!.expiry + BigInt(REQUOTE_SECONDS));
  }, 200_000);

  test('withdraws everything once its rates have been overdue for an hour', async () => {
    const { engine, feed, settledWith } = await start();
    await settledWith(2);
    feed.isDown = true;
    await parts.fork.client.setBlockTimestampInterval({ interval: 30 });
    const watching = setInterval(engine.refresh, 1_000);
    const stopped = await whileMining(parts.fork, engine.stopped, {
      what: 'overdue rates to stop it',
    });
    clearInterval(watching);
    expect(stopped.halt).toContain('reference-read-failed');
    expect(await parts.ownOffers()).toHaveLength(0);
  }, 200_000);
});
