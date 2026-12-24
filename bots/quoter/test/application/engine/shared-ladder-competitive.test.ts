import type { Hex } from 'viem';

import { describe, expect, test } from 'vitest';

import type { LadderReading, ReferenceReading } from '../../../src/application/engine/readings';
import type { SharedLadderReading } from '../../../src/application/engine/shared-ladder';
import type { LadderConfig, LadderMarketState, LadderQuoteSet } from '../../../src/domain/ladder';

import {
  decideSharedLadder,
  sharedPrepareRequest,
} from '../../../src/application/engine/shared-ladder';
import { validateLadderConfig } from '../../../src/domain/ladder';
import { ladderDesks } from '../../../src/domain/ladder-desk';

const a: Hex = `0x${'a1'.repeat(32)}`;
const b: Hex = `0x${'b2'.repeat(32)}`;
const groupId: Hex = `0x${'01'.repeat(32)}`;
const sellsA = `sells:${a}`;

const config = (marketId: Hex, overrides: Partial<LadderConfig> = {}) =>
  validateLadderConfig({
    marketId,
    quotePremiumBps: 0n,
    spreadBps: 2n,
    stepBps: 1n,
    rungCount: 1,
    sizeSkewBps: 0n,
    lowerRateBudgetAssets: 1_000n,
    higherRateBudgetAssets: 1_000n,
    targetMarketExposureAssets: 500n,
    maximumTotalExposureAssets: 1_000n,
    minimumOfferAssets: 1n,
    groupMode: 'shared-rung',
    loopIntervalSeconds: 60,
    bookCrossedCooldownSeconds: 180,
    movementToleranceBps: 0n,
    minimumRateBps: 0n,
    maximumRateBps: 2_000n,
    sharedLendBudget: true,
    minimumEquityAssets: 950n,
    ...overrides,
  });
const configs = { [a]: config(a), [b]: config(b) };
const desk = ladderDesks(Object.values(configs))[0]!;

const state = (cash: bigint, credit: bigint): LadderMarketState => ({
  lowerRateCapacityAssets: credit,
  higherRateCapacityAssets: cash,
  targetMarketCapacityAssets: 500n,
  maximumTotalCapacityAssets: 1_000n,
  cashBalanceAssets: cash,
  creditAssets: credit,
  minimumOfferUnits: 1n,
});
const member = (marketId: Hex, market: LadderMarketState): LadderReading => ({
  strategy: 'ladder',
  marketId,
  block: 100,
  guard: { ok: true, value: { lossFactor: 0n, acceptedLossFactor: 0n, defaulted: true } },
  active: { ok: true, value: { consumption: [] } },
  market: { ok: true, value: market },
});

type Holdings = Extract<SharedLadderReading['holdings'], { ok: true }>['value'];
const reading = (
  { cash = 1_000n, credit = 0n }: { cash?: bigint; credit?: bigint } = {},
  holdings: Partial<Holdings> = {},
): SharedLadderReading => ({
  ownReadsFailed: {},
  deskId: desk.key,
  marketIds: desk.marketIds,
  block: 100,
  members: { [a]: member(a, state(cash, credit)), [b]: member(b, state(cash, 0n)) },
  holdings: {
    ok: true,
    value: { retained: {}, held: {}, componentOf: {}, withdrawing: false, ...holdings },
  },
});

const reference = (at: number, lend = 612n, resell = 388n) => ({
  status: 'ready' as const,
  value: {
    ok: true as const,
    value: {
      mode: 'variable' as const,
      rateBps: (lend + resell) / 2n,
      observationId: `competitive:${at}`,
      sideRates: { lowerRateBps: resell, higherRateBps: lend },
      fairRateBps: 550n,
    },
  } satisfies ReferenceReading,
});
const input = (seen: SharedLadderReading, at = 1) => ({
  desk,
  configs,
  reading: seen,
  references: { [a]: reference(at), [b]: reference(at, 700n, 400n) },
  view: { live: [] },
});
const request = (seen: SharedLadderReading, at?: number) =>
  sharedPrepareRequest(input(seen, at))?.components;

/** The same desk, holding what `components` published, with `intact` false once a fill took part. */
const holding = (
  components: Readonly<Record<string, readonly LadderQuoteSet[]>>,
  intact = true,
) => ({
  retained: Object.fromEntries(
    Object.entries(components).map(([id, quotes]) => [id, { quotes, intact }]),
  ),
  held: Object.fromEntries(
    Object.keys(components).map((id) => [id, [{ groupId, marketIds: [a, b] }]]),
  ),
});

describe('a ladder priced on both sides', () => {
  test('quotes each side at its own rate in each market', () => {
    const { buys, [sellsA]: sells } = request(reading({ credit: 50n }))!;
    expect(buys!.map((quote) => quote.higher.map((rung) => rung.rateBps))).toEqual([
      [612n],
      [700n],
    ]);
    expect(sells![0]!.lower).toEqual([{ index: 0, rateBps: 388n, assets: 50n }]);
    expect(buys![0]!.centerRateBps).toBe(500n);
  });

  test('keeps its offers through fills until the rates are read anew', () => {
    const published = request(reading({ credit: 50n }))!;
    const filled = reading({ cash: 900n, credit: 150n }, holding(published, false));
    expect(request(filled)).toBeUndefined();
    expect(Object.keys(request(filled, 2)!)).toContain('buys');
  });

  test('refills an offer that is nearly used up, at its standing rate', () => {
    const published = request(reading())!;
    const left = (remainingUnits: bigint) => {
      const seen = reading({ cash: 950n }, holding(published, false));
      const consumption = [
        {
          groupId,
          marketId: a,
          side: 'higher' as const,
          groupRateBps: 612n,
          maxUnits: 500n,
          consumed: 500n - remainingUnits,
          remainingUnits,
        },
      ];
      const active = { ok: true as const, value: { consumption } };
      const members = { ...seen.members, [a]: { ...seen.members[a]!, active } };
      return request({ ...seen, members });
    };
    expect(left(125n)).toBeUndefined();
    const { buys } = left(124n)!;
    expect(buys!.map((quote) => quote.higher)).toEqual([
      [{ index: 0, rateBps: 612n, assets: 500n }],
      [{ index: 0, rateBps: 700n, assets: 500n }],
    ]);
  });

  test('publishes again at once when its offers are gone', () => {
    const published = request(reading())!;
    const gone = reading({}, { ...holding(published, false), held: {} });
    expect(Object.keys(request(gone)!)).toEqual(['buys']);
  });

  test('withdraws at once a side it may no longer quote', () => {
    const published = request(reading({ credit: 50n }))!;
    const componentOf = { [groupId]: sellsA };
    const sold = reading({ credit: 0n }, { ...holding(published, false), componentOf });
    const live = [{ id: 'sell', detail: { groupId, buy: false } }];
    const decided = decideSharedLadder({
      ...input(sold),
      view: { live },
      prepare: { status: 'unrequested' },
    });
    expect(decided.act).toMatchObject({ kind: 'cancel' });
  });
});

describe('a market that holds all it may', () => {
  test.each([0n, 124n])('leaves the shared buys to the others with room for %s', (room) => {
    const seen = reading({ credit: 495n, cash: 505n });
    const full = { ...state(505n, 495n), higherRateCapacityAssets: room };
    const members = { ...seen.members, [a]: member(a, full) };
    const { buys, [sellsA]: sells } = request({ ...seen, members })!;
    expect(buys!.map((quote) => quote.marketId)).toEqual([b]);
    expect(buys![0]!.higher[0]!.assets).toBe(500n);
    expect(sells![0]!.lower[0]!.assets).toBe(495n);
  });
});

describe('the equity floor', () => {
  const decide = (seen: SharedLadderReading) =>
    decideSharedLadder({ ...input(seen), prepare: { status: 'pending' } });

  test('halts once cash and credit together fall below it', () => {
    expect(decide(reading({ cash: 600n, credit: 300n }))).toMatchObject({
      halt: 'equity-below-minimum',
      detail: { status: 'halted', stage: 'equity', errorName: 'EquityBelowMinimum' },
    });
  });

  test('values credit at its fair rate, whatever the desk quotes', () => {
    const YEAR = 31_536_000n;
    const seen = reading({ cash: 600n, credit: 0n });
    const dated = { observedTimestamp: 1n, maturityTimestamp: 1n + YEAR };
    const worth = (credit: bigint) =>
      decide({
        ...seen,
        members: { ...seen.members, [a]: member(a, { ...state(600n, credit), ...dated }) },
      }).halt;
    // 5.5% for a year takes 370 to 350.7 and 368 to 348.8.
    expect(worth(370n)).toBeUndefined();
    expect(worth(368n)).toBe('equity-below-minimum');
  });

  test('halts by name once bad debt moves a loss factor', () => {
    const seen = reading({ cash: 700n });
    const { active: _active, market: _market, ...rest } = seen.members[a]!;
    const guard = {
      ok: true as const,
      value: { lossFactor: 1n, acceptedLossFactor: 0n, defaulted: true },
    };
    const halted = decide({ ...seen, members: { ...seen.members, [a]: { ...rest, guard } } });
    expect(halted).toMatchObject({
      halt: 'loss-factor-moved',
      detail: { stage: 'loss-factor', failedMarketId: a },
    });
  });

  test('does not halt for cash that was lent', () => {
    expect(decide(reading({ cash: 600n, credit: 400n })).halt).toBeUndefined();
  });

  test('needs one shared budget, so that every market counts toward it', () => {
    const { sharedLendBudget: _shared, ...alone } = config(a);
    expect(() => validateLadderConfig(alone)).toThrow('requires sharedLendBudget');
  });
});
