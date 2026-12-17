import { until } from '@repo/engine/testing';
import { MemoryStore } from '@repo/kernel/testing';
import { readJournalFile } from '@repo/kit';
import { setTimeout as sleep } from 'node:timers/promises';
import { afterEach, describe, expect, it } from 'vitest';

import type { World } from './bot';

import { decide } from '../../src/roll';
import {
  addBorrower,
  keyOf,
  marketKeyOf,
  SECOND_DEPLOYMENT,
  startBot,
  userAt,
  worldMaturingIn,
} from './bot';

type Bot = Awaited<ReturnType<typeof startBot>>;

const bots: Bot[] = [];
afterEach(async () => {
  for (const bot of bots.splice(0)) await bot.shutdown();
});

const started = async (parameters: Parameters<typeof startBot>[0]) => {
  const bot = await startBot(parameters);
  bots.push(bot);
  await until(() => bot.state().lifecycle.kind === 'running', 'the kernel running');
  return bot;
};

/** A clock the test moves forward by hand, on top of the wall clock. */
const skewed = () => {
  const clock = { skew: 0 };
  return { clock, now: () => Date.now() + clock.skew };
};

const signedFor = (bot: Bot, index: number) =>
  bot.signedUsers().filter((user) => user === userAt(index));

const admitted = (bot: Bot) => Object.keys(bot.state().plans);

const debtOf = (world: World, index: number) => world.borrowers.get(userAt(index))?.debt;

/** The skip reason of a position the bot has read, from its reading, not from its log. */
const decisionFor = (bot: Bot, world: World, index: number) => {
  const record = bot.runner.read(bot.nodes.positions)?.keys[keyOf(world, userAt(index))];
  const { schedule, minDebts } = bot.settings;
  return record?.status === 'present'
    ? decide(record.value, record.basis, { lead: BigInt(schedule.leadSeconds), minDebts })
    : undefined;
};

/** Mines `blocks` empty blocks, each read before the next. */
const heads = async (bot: Bot, blocks: number) => {
  for (let block = 0; block < blocks; block++) {
    const reads = bot.events('source.read').length;
    bot.chain.mine(false);
    await until(() => bot.events('source.read').length > reads, 'a read of the new head');
  }
};

describe('the roller on the engine', () => {
  it('rolls nothing before the lead', async () => {
    const world = worldMaturingIn(2 * 60);
    addBorrower(world, 1);
    const bot = await started({ world });
    await heads(bot, 5);
    expect(admitted(bot)).toStrictEqual([]);
    expect(bot.chain.signed).toStrictEqual([]);
  });

  it('rolls a position read just before the lead once the lead starts, though its reading never changed', async () => {
    const { clock, now } = skewed();
    const world = worldMaturingIn(62);
    addBorrower(world, 1);
    const bot = await started({ world, now });
    await heads(bot, 2);
    expect(decisionFor(bot, world, 1)).toStrictEqual({ rollable: false, reason: 'outside_lead' });
    expect(bot.chain.signed).toStrictEqual([]);
    clock.skew = 3 * 60_000;
    await heads(bot, 3);
    await until(() => signedFor(bot, 1).length === 1, 'the roll once the lead starts');
  });

  it('rolls three hours before maturity under a six-hour lead', async () => {
    const world = worldMaturingIn(3 * 60);
    addBorrower(world, 1);
    const schedule = { leadSeconds: 6 * 3_600, warnSeconds: 7 * 3_600, pageSeconds: 2 * 3_600 };
    const bot = await started({ world, schedule });
    bot.chain.mine(false);
    await until(() => signedFor(bot, 1).length === 1, 'the roll');
  });

  it('rolls every opted-in position with debt inside the lead, the largest debt first', async () => {
    const world = worldMaturingIn(30);
    addBorrower(world, 1, { debt: 5n });
    addBorrower(world, 2, { debt: 7n });
    const bot = await started({ world });
    bot.chain.mine(false);
    await until(() => bot.signedUsers().length === 2, 'both rolls signed');
    expect(bot.signedUsers()).toStrictEqual([userAt(2), userAt(1)]);
    bot.mining(true);
    await until(
      () => [...world.borrowers.values()].every(({ debt }) => debt === 0n),
      'both rolls landed',
    );
    bot.mining(false);
    expect(bot.state().lifecycle.kind).toBe('running');
  });

  it('stops rolling once failed position reads let the fact expire', async () => {
    const { clock, now } = skewed();
    const world = worldMaturingIn(30);
    world.simulateReverts = true;
    addBorrower(world, 1);
    const bot = await started({ world, now, positionsValidMs: 1_000 });
    bot.chain.mine(false);
    await until(() => world.simulations === 1, 'the failed preparation');
    world.lensFails = true;
    world.simulateReverts = false;
    clock.skew = 2_000;
    await heads(bot, 6);
    expect(bot.runner.read(bot.nodes.positions)?.coverage.status).toBe('failed');
    expect(admitted(bot)).toStrictEqual([]);
    world.lensFails = false;
    bot.chain.mine(false);
    await until(() => signedFor(bot, 1).length === 1, 'the roll on a fresh read');
  });

  it('rolls nothing once the configs read it rests on expires, however fresh the positions', async () => {
    const { clock, now } = skewed();
    const world = worldMaturingIn(30);
    world.lensFails = true;
    addBorrower(world, 1);
    const bot = await started({ world, now, positionsValidMs: 10 * 60_000 });
    await heads(bot, 2);
    world.scanFails = true;
    clock.skew = 61_000;
    world.lensFails = false;
    await heads(bot, 6);
    expect(bot.chain.signed).toStrictEqual([]);
    expect(world.borrowers.get(userAt(1))?.debt).toBe(1_000_000_000n);
  });

  it('stops dispatching at maturity', async () => {
    const { clock, now } = skewed();
    const world = worldMaturingIn(1);
    addBorrower(world, 1);
    const bot = await started({ world, now, positionsValidMs: 10 * 60_000 });
    const signing = bot.chain.holdSigning();
    bot.chain.mine(false);
    await until(() => admitted(bot).length === 1, 'the roll submitted');
    clock.skew = 2 * 60_000;
    signing.open();
    await sleep(200);
    expect(bot.chain.signed).toStrictEqual([]);
  });

  it('stops dispatching at a config end before maturity', async () => {
    const { clock, now } = skewed();
    const world = { ...worldMaturingIn(30), end: BigInt(Math.floor(Date.now() / 1_000) + 60) };
    addBorrower(world, 1);
    const bot = await started({ world, now, positionsValidMs: 10 * 60_000 });
    const signing = bot.chain.holdSigning();
    bot.chain.mine(false);
    await until(() => admitted(bot).length === 1, 'the roll submitted');
    clock.skew = 2 * 60_000;
    signing.open();
    await sleep(200);
    expect(bot.chain.signed).toStrictEqual([]);
  });

  it('still resolves a roll sent before maturity that lands after it', async () => {
    const { clock, now } = skewed();
    const world = worldMaturingIn(1);
    addBorrower(world, 1);
    const bot = await started({ world, now });
    bot.chain.mine(false);
    await until(() => signedFor(bot, 1).length === 1, 'the roll sent');
    clock.skew = 2 * 60_000;
    bot.chain.mine();
    await until(() => debtOf(world, 1) === 0n, 'the roll landed');
  });

  it('does not send a roll whose config was disabled before it was signed', async () => {
    const world = worldMaturingIn(30);
    const borrower = addBorrower(world, 1);
    const bot = await started({ world });
    const signing = bot.chain.holdSigning();
    bot.chain.mine(false);
    await until(() => admitted(bot).length === 1, 'the roll submitted');
    borrower.enabled = false;
    await heads(bot, 2);
    signing.open();
    await heads(bot, 2);
    await sleep(50);
    expect(bot.chain.signed).toStrictEqual([]);
  });

  it('drops a position someone else rolled', async () => {
    const world = worldMaturingIn(30);
    const borrower = addBorrower(world, 1);
    borrower.debt = 0n;
    const bot = await started({ world });
    await heads(bot, 3);
    expect(admitted(bot)).toStrictEqual([]);
    expect(decisionFor(bot, world, 1)).toStrictEqual({ rollable: false, reason: 'no_debt' });
  });

  it('skips a position whose debt is below the floor, and rolls one at it', async () => {
    const world = worldMaturingIn(30);
    addBorrower(world, 1, { debt: 999_999n });
    addBorrower(world, 2, { debt: 1_000_000n });
    const bot = await started({ world, minDebt: 1_000_000n });
    bot.chain.mine(false);
    await until(() => signedFor(bot, 2).length === 1, 'the roll at the floor');
    await heads(bot, 3);
    expect(decisionFor(bot, world, 1)).toStrictEqual({ rollable: false, reason: 'below_floor' });
    expect(signedFor(bot, 1)).toStrictEqual([]);
  });

  it('skips a position whose Blue Market cannot absorb its debt', async () => {
    const world = worldMaturingIn(30);
    world.blueLiquidity = 1n;
    addBorrower(world, 1);
    const bot = await started({ world });
    await heads(bot, 3);
    expect(admitted(bot)).toStrictEqual([]);
    expect(decisionFor(bot, world, 1)).toStrictEqual({ rollable: false, reason: 'blue_illiquid' });
    world.blueLiquidity = 10n ** 15n;
    bot.chain.mine(false);
    await until(() => signedFor(bot, 1).length === 1, 'the roll once Blue is liquid');
  });

  it('rolls a borrower who opts in inside the lead', async () => {
    const world = worldMaturingIn(20);
    const bot = await started({ world });
    await heads(bot, 2);
    addBorrower(world, 1);
    await sleep(100);
    bot.chain.mine(false);
    await until(() => {
      const market = bot.runner.read(bot.nodes.configs)?.keys[marketKeyOf(world)];
      return market?.status === 'present' && market.value.configs.length === 1;
    }, 'the opt-in read');
    bot.chain.mine(false);
    await until(() => signedFor(bot, 1).length === 1, 'the roll');
  });

  it('rolls through an authorized deployment when the cheaper one lost its Midnight authorization', async () => {
    const world = worldMaturingIn(30);
    world.deployments = [world.deployments[0]!, SECOND_DEPLOYMENT];
    world.unauthorized.add(world.deployments[0]!);
    addBorrower(world, 1);
    const bot = await started({ world });
    bot.mining(true);
    await until(() => debtOf(world, 1) === 0n, 'the roll landed');
    bot.mining(false);
    expect(bot.signedTargets()).toStrictEqual([SECOND_DEPLOYMENT]);
    expect(world.simulations).toBe(1);
  });

  it('backs a reverting position off and rolls it once it simulates', async () => {
    const world = worldMaturingIn(30);
    world.simulateReverts = true;
    addBorrower(world, 1);
    const bot = await started({ world });
    bot.chain.mine(false);
    await until(() => world.simulations === 1, 'the revert');
    await until(
      () => Object.keys(bot.runner.read(bot.nodes.rolls.backoff.state)?.keys ?? {}).length === 1,
      'the backoff',
    );
    world.simulateReverts = false;
    await heads(bot, 6);
    await until(() => signedFor(bot, 1).length === 1, 'the roll after its backoff');
  });
});

describe("the roller's journal", () => {
  it('journals a positions read that moved nothing a decision rests on as an empty delta', async () => {
    const world = worldMaturingIn(30);
    for (let index = 1; index <= 5; index++) addBorrower(world, index);
    world.simulateReverts = true;
    const bot = await started({ world });
    for (let block = 1; block <= 8; block++) {
      if (block === 5) world.blueLiquidity += 10n ** 12n;
      bot.chain.mine(false);
      await until(
        () =>
          Object.values(bot.runner.read(bot.nodes.positions)?.keys ?? {}).some(
            (record) =>
              record.status === 'present' &&
              (record.basis as { block?: number }).block === bot.chain.height,
          ),
        'the positions read of the new head',
      );
    }
    const journaled = async () => {
      const changed: number[] = [];
      for await (const read of readJournalFile(bot.journalPath)) {
        const writes = read.kind === 'entry' && read.entry.kind === 'step' ? read.entry.writes : [];
        for (const write of writes)
          if (write.node === 'lens.reads' && 'delta' in write)
            changed.push(Object.keys(write.delta.entries).length);
      }
      return changed;
    };
    let changed = await journaled();
    while (changed.length < 7) {
      await sleep(10);
      changed = await journaled();
    }
    expect(changed.filter((count) => count > 0)).toStrictEqual([]);
  });
});

describe('the roller screening its borrowers', () => {
  it('never rolls a borrower screening blocks, and rolls the others', async () => {
    const world = worldMaturingIn(30);
    addBorrower(world, 1);
    addBorrower(world, 2, { debt: 7_000_000_000n });
    world.blocked.add(userAt(2));
    const bot = await started({ world });
    bot.mining(true);
    await until(() => debtOf(world, 1) === 0n, 'the approved roll landed');
    bot.mining(false);
    await heads(bot, 3);
    expect(signedFor(bot, 2)).toStrictEqual([]);
    expect(debtOf(world, 2)).toBe(7_000_000_000n);
  });

  it('rolls nothing for a borrower without a verdict, and rolls them once a screen answers', async () => {
    const world = worldMaturingIn(30);
    world.screeningDown = true;
    addBorrower(world, 1);
    const bot = await started({ world });
    bot.chain.mine(false);
    await until(() => world.screens > 0, 'a screen with no verdict');
    await heads(bot, 3);
    expect(admitted(bot)).toStrictEqual([]);
    expect(bot.chain.signed).toStrictEqual([]);
    world.screeningDown = false;
    bot.mining(true);
    await until(() => debtOf(world, 1) === 0n, 'the roll once screening answers');
    bot.mining(false);
  });
});

describe('the roller across a restart', () => {
  it('rolls once the lead starts after a restart before it', async () => {
    const { clock, now } = skewed();
    const store = new MemoryStore();
    const world = worldMaturingIn(70);
    addBorrower(world, 1);
    const first = await started({ world, store, now });
    await heads(first, 2);
    expect(admitted(first)).toStrictEqual([]);
    await first.shutdown();
    clock.skew = 20 * 60_000;
    const second = await started({
      world,
      store,
      now,
      chain: first.chain,
      enrollment: 'enrolled',
      runId: 'second',
    });
    second.chain.mine(false);
    await until(() => signedFor(second, 1).length === 1, 'the roll after the restart');
  });

  it('rolls what is left after a restart inside the lead, and nothing twice', async () => {
    const store = new MemoryStore();
    const world = worldMaturingIn(30);
    addBorrower(world, 1);
    const first = await started({ world, store });
    first.mining(true);
    await until(() => debtOf(world, 1) === 0n, 'the first roll landed');
    first.mining(false);
    expect(await first.shutdown()).toBeGreaterThan(0);
    const signedBefore = first.chain.signed.length;
    addBorrower(world, 2);
    const second = await started({
      world,
      store,
      chain: first.chain,
      enrollment: 'enrolled',
      runId: 'second',
    });
    second.mining(true);
    await until(() => debtOf(world, 2) === 0n, 'the second roll landed');
    second.mining(false);
    expect(second.signedUsers().slice(signedBefore)).toStrictEqual([userAt(2)]);
  });
});
