import { MAX_COST_LEVEL_AGE_MS, venuePairKey } from '@repo/swaps';
import { parseUnits } from 'viem';
import { describe, expect, it } from 'vitest';

import type { PricedToken } from '../src/discovery/token-prices';
import type { LensOut } from '../src/state/positions';

import { ORACLE_PRICE_SCALE } from '../src/constants';
import {
  liquidationTask,
  positionBid,
  positionConflicts,
  pricingOf,
  readingAt,
  routeKeyOf,
  sizePosition,
  taskOf,
} from '../src/liquidation';
import { wantedBy } from '../src/routes';
import {
  collateralAt,
  curveCosting,
  FAR_MATURITY,
  keyedOf,
  LOAN,
  marketIdAt,
  NATIVE,
  outAt,
  PRICES,
  PRICING_NOW,
  pricingFor,
  readingsOf,
  unhealthy,
} from './scenario/bot';

const OPTIONS = { seizeCapMarginBps: 0, headroomFloorBps: 0 };

const sized = (slots: number[], amount = 100n, writeOff = false) =>
  sizePosition(
    { out: outAt({ ...unhealthy(0, 1, slots), amount, writeOff }, 100n, FAR_MATURITY), block: 7 },
    OPTIONS,
    { prices: readingsOf(PRICES), now: PRICING_NOW },
  );

describe('the USD swap floor', () => {
  const size = (out: LensOut, price?: PricedToken, expiry = PRICING_NOW + 1) =>
    sizePosition(
      { out, block: 1 },
      { seizeCapMarginBps: 30, headroomFloorBps: 3 },
      {
        prices: price ? readingsOf({ [LOAN]: price }, expiry) : {},
        now: PRICING_NOW,
      },
    );

  const dollar = { decimals: 6, priceE8: parseUnits('1', 8) };
  const oneSat = () => {
    const out = outAt(unhealthy(0, 1), 4_000n, 100n);
    out.healthy = true;
    out.debt = 555n;
    out.collaterals = out.collaterals.map((slot) => ({
      ...slot,
      amt: 3_923n,
      price: 570n * ORACLE_PRICE_SCALE,
    }));
    return out;
  };

  it('rechecks the same one-satoshi seize when the loan price changes or expires', () => {
    const out = oneSat();
    const dust = size(out, dollar);
    expect(dust.plans).toHaveLength(0);
    expect(dust.skips).toMatchObject([{ reason: 'below_swap_floor', postMaturityMode: true }]);
    const routes = (sizing: typeof dust) =>
      wantedBy(keyedOf({ position: sizing }), () => true, { routes: undefined, now: PRICING_NOW })
        .routes.size;
    expect(routes(dust)).toBe(0);
    expect(routes(size({ ...out, debt: 20_000n }, dollar))).toBe(1);
    expect(routes(size(out, { ...dollar, priceE8: parseUnits('20', 8) }))).toBe(1);
    expect(routes(size(out, dollar, PRICING_NOW))).toBe(1);
    expect(routes(size(out))).toBe(1);
  });

  it.each([
    { decimals: 6, usd: '1', first: 10_000n },
    { decimals: 18, usd: '2000', first: 5_000_000_000_000n },
    { decimals: 8, usd: '3', first: 333_334n },
  ])(
    'keeps the first qualifying unit and a smaller swap-free sibling at $usd USD with $decimals decimals',
    ({ decimals, usd, first }) => {
      const out = outAt(unhealthy(0, 1, [0, 1, 2]), 4_000n, 100n);
      out.healthy = true;
      out.debt = first * 2n;
      out.collaterals = out.collaterals.map((slot) => ({
        ...slot,
        amt: slot.index === 2 ? first : first - 1n,
      }));
      const { plans, skips } = size(out, { decimals, priceE8: parseUnits(usd, 8) });
      expect(plans.map((plan) => plan.collateralIndex).toSorted((a, b) => a - b)).toEqual([1, 2]);
      expect(skips).toMatchObject([{ collateralIndex: 0, reason: 'below_swap_floor' }]);
    },
  );

  it('does not suppress partial bad debt or a full write-off', () => {
    const out = oneSat();
    out.collaterals = out.collaterals.map((slot) => ({ ...slot, amt: 1n }));
    expect(size({ ...out, badDebt: 4n }, dollar).plans).toMatchObject([{ seizedAssets: 1n }]);
    expect(size({ ...out, badDebt: out.debt }, dollar).plans).toMatchObject([
      { seizedAssets: 0n, repaidUnits: 0n },
    ]);
  });

  it('filters normal and post-maturity swaps independently', () => {
    const out = oneSat();
    out.healthy = false;
    out.debt = 551n;
    out.maxDebt = 490n;
    out.collaterals = out.collaterals.map((slot) => ({ ...slot, amt: 1n }));
    expect(size(out, dollar).skips).toMatchObject([
      { reason: 'below_swap_floor', postMaturityMode: false },
      { reason: 'below_swap_floor', postMaturityMode: true },
    ]);
  });
});

describe('a position bid', () => {
  it('ranks gross while a route or its curve is unknown, cold or too old to trust', () => {
    const gross = positionBid(sized([0]), pricingFor(), PRICING_NOW);
    expect(positionBid(sized([0]), pricingFor({ bps: 100 }, false), PRICING_NOW)).toBe(gross);
    expect(
      positionBid(
        sized([0]),
        pricingFor({ bps: 100, ageMs: MAX_COST_LEVEL_AGE_MS + 1 }),
        PRICING_NOW,
      ),
    ).toBe(gross);
    expect(positionBid(sized([0]), pricingFor({ bps: 0 }), PRICING_NOW)).toBe(gross);
  });

  it('charges a trusted curve its cost at the position’s own size', () => {
    const gross = positionBid(sized([0]), pricingFor(), PRICING_NOW);
    // 1% of a 100-token seize at one dollar a token.
    expect(positionBid(sized([0]), pricingFor({ bps: 100 }), PRICING_NOW)).toBe(gross - 10n ** 8n);
    expect(positionBid(sized([0], 200n), pricingFor({ bps: 100 }), PRICING_NOW)).toBe(
      positionBid(sized([0], 200n), pricingFor(), PRICING_NOW) - 2n * 10n ** 8n,
    );
  });

  it('lets a cheap route outbid a larger gross surplus whose route costs more', () => {
    const cheap = positionBid(sized([0]), pricingFor({ bps: 0 }), PRICING_NOW);
    expect(positionBid(sized([0], 200n), pricingFor(), PRICING_NOW)).toBeGreaterThan(cheap);
    expect(positionBid(sized([0], 200n), pricingFor({ bps: 9_000 }), PRICING_NOW)).toBeLessThan(
      cheap,
    );
  });

  it('costs a loan-token slot nothing, and bids an unpriced position below any negative score', () => {
    expect(positionBid(sized([1]), pricingFor(), PRICING_NOW)).toBeGreaterThan(0n);
    const losing = positionBid(sized([0]), pricingFor({ bps: 9_999 }), PRICING_NOW);
    expect(losing).toBeLessThan(0n);
    expect(positionBid(sized([0]), { ...pricingFor(), prices: {} }, PRICING_NOW)).toBeLessThan(
      losing,
    );
  });
});

describe('a position’s pricing', () => {
  const pair = (market: number) => ({ collateral: collateralAt(market), loan: LOAN });
  const routeOf = (market: number) => ({
    [routeKeyOf(collateralAt(market), LOAN)]: { pair: pair(market), resolvedAt: 0 },
  });
  const curveOf = (market: number) => ({ [venuePairKey(pair(market))]: curveCosting(100, 0) });

  it('reads a price or a route past its expiry as absent', () => {
    const net = pricingFor({ bps: 100 });
    const at = (pricing: typeof net) => positionBid(sized([0]), pricing, PRICING_NOW);
    expect(at({ ...net, routes: readingsOf(routeOf(0), PRICING_NOW) })).toBe(
      at(pricingFor({ bps: 100 }, false)),
    );
    expect(at({ ...net, prices: readingsOf(PRICES, PRICING_NOW) })).toBe(
      at({ ...net, prices: {} }),
    );
  });

  it('keeps only the readings its activated collaterals can price against, expired ones included', () => {
    const pricing = {
      prices: readingsOf({
        [LOAN]: { priceE8: 1n, decimals: 18 },
        [collateralAt(0)]: { priceE8: 1n, decimals: 18 },
        [NATIVE]: { priceE8: 1n, decimals: 18 },
      }),
      routes: readingsOf({ ...routeOf(0), ...routeOf(5) }, 0),
      curves: readingsOf({ ...curveOf(0), ...curveOf(5) }),
      venues: ['0x'] as const,
    };
    const own = pricingOf(outAt(unhealthy(0, 1), 100n, FAR_MATURITY), pricing, NATIVE);
    expect(Object.keys(own.prices)).toStrictEqual([LOAN, NATIVE]);
    expect(Object.keys(own.routes)).toStrictEqual(Object.keys(routeOf(0)));
    expect(Object.keys(own.curves)).toStrictEqual(Object.keys(curveOf(0)));
  });
});

describe('the task a position acts under', () => {
  it('separates a write-off from the liquidations that share its conflict', () => {
    expect(taskOf(sized([0]))).toBe('liquidate');
    expect(taskOf(sized([0], 100n, true))).toBe('writeoff');
    const [liquidate, writeOff] = (['liquidate', 'writeoff'] as const).map((task) =>
      liquidationTask({ bid: 1n, task }, '0xm:0xb'),
    );
    expect([liquidate!.name, writeOff!.name]).toStrictEqual(['liquidate', 'writeoff']);
    expect(writeOff!.conflicts).toStrictEqual(liquidate!.conflicts);
    expect(liquidate!.conflicts).toStrictEqual(positionConflicts('0xm:0xb'));
  });
});

describe('a position read', () => {
  const { blockTimestamp: _, ...out } = outAt(unhealthy(0, 1), 100n, FAR_MATURITY);
  const read = { marketId: marketIdAt(0), borrower: unhealthy(0, 1).borrower, out };

  it('is read at the block and block timestamp its basis names', () => {
    expect(readingAt(read, { block: 9, blockHash: '0x9', blockTimestamp: 18n })).toStrictEqual({
      ...read,
      out: { ...out, blockTimestamp: 18n },
      block: 9,
    });
  });

  it('reads as nothing under a basis without a block timestamp', () => {
    expect(readingAt(read, { block: 9, blockHash: '0x9' })).toBeUndefined();
  });
});
