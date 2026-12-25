import { makerTick, priceAt } from '@repo/fixed-income';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';

import type { CompetitiveFork } from './competitive-harness';

import {
  CAPITAL,
  MARKETS,
  PINNED_FORK_TIMESTAMP,
  startCompetitiveBot,
  startCompetitiveFork,
} from './competitive-harness';
import { MARKET } from './constants';
import { publishMakerSell, takeMakerLend } from './fork-actions';
import { followHead, whileMining } from './kernel-harness';

/** A rival resells at 3%. */
const RIVAL_SELL_TICK = BigInt(
  makerTick(priceAt(0.03, MARKET.maturity - Number(PINNED_FORK_TIMESTAMP)), false, 4),
);
const LENT = 200_000_000n;
const LENT_AGAIN = 190_000_000n;

describe('a competitive ladder on a pinned Base fork', () => {
  let parts: CompetitiveFork | undefined;
  let abandon: (() => Promise<void>) | undefined;

  beforeAll(async () => {
    parts = await startCompetitiveFork(8558);
  }, 60_000);

  afterAll(async () => {
    await abandon?.();
    await parts?.stop();
  });

  test('lends, resells what it lent, and withdraws everything once it is worth too little', async () => {
    const { fork, router, setCash, ownOffers } = parts!;
    await setCash(CAPITAL);
    expect((await publishMakerSell(fork, router, RIVAL_SELL_TICK)).status).toBe('success');
    const { engine: running, settled, settledWith } = await startCompetitiveBot(parts!);
    abandon = running.abandon;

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
