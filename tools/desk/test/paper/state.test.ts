import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import type { Saved } from '../../src/paper/state';

import { DeskDatasetError } from '../../src/errors';
import { appendJournal, loadState, rememberFinds, saveState } from '../../src/paper/state';
import { paperFigures, renderStatus } from '../../src/paper/status';
import { DAY, MARKET, marketRecord, T0 } from '../fixtures';

const newDirectory = () => mkdtemp(path.join(tmpdir(), 'desk-paper-'));

const saved: Saved = {
  started: T0,
  capital: 1_000,
  benchmark: 1_004,
  markets: [marketRecord()],
  desk: {
    time: T0 + 36.5 * DAY,
    publications: 3,
    beaten: [],
    live: [],
    portfolio: {
      cash: 500,
      interest: 2,
      carry: 5,
      resaleGain: 4,
      badDebt: 0,
      gas: 1,
      fills: [],
      positions: [[MARKET, { units: 520, value: 510 }]],
    },
  },
};

describe('the saved desk', () => {
  it('reads back what was written', async () => {
    const directory = await newDirectory();
    expect(await loadState(directory)).toBeUndefined();
    await saveState(directory, saved);
    expect(await loadState(directory)).toEqual(saved);
    expect(await readdir(directory)).toEqual(['state.json']);
  });

  it('refuses to start over from a damaged file', async () => {
    const directory = await newDirectory();
    await writeFile(path.join(directory, 'state.json'), '{"started":');
    await expect(loadState(directory)).rejects.toThrow(DeskDatasetError);
  });
});

it('keeps one compressed journal a day', async () => {
  const directory = await newDirectory();
  await appendJournal(directory, T0, { round: 1 });
  await appendJournal(directory, T0 + 1, { round: 2 });
  await appendJournal(directory, T0 + DAY, { round: 3 });
  const files = (await readdir(directory)).toSorted();
  expect(files).toHaveLength(2);
  const first = gunzipSync(await readFile(path.join(directory, files[0]!))).toString('utf8');
  expect(first).toBe(`{"t":${T0},"round":1}\n{"t":${T0 + 1},"round":2}\n`);
});

it('counts an offer that stays in the book once, at its best', () => {
  const offer = { market: MARKET, kind: 'cheap-loan' as const, rate: 0.1, dollars: 100 };
  const first = rememberFinds([], [{ ...offer, gain: 1 }], T0);
  const second = rememberFinds(first, [{ ...offer, gain: 3 }], T0 + 300);
  expect(second).toEqual([{ t: T0, market: MARKET, kind: 'cheap-loan', gain: 3 }]);
  expect(rememberFinds(second, [], T0 + 31 * DAY)).toEqual([]);
});

describe('status', () => {
  it('compares the desk with Blue', () => {
    const figures = paperFigures(saved);
    expect(figures).toMatchObject({ equity: 1_010, lent: 510, profit: 10, overBlue: 6 });
    expect(figures.rate).toBeCloseTo(0.1, 12);
    expect(figures.blueRate).toBeCloseTo(0.04, 12);
  });

  it('says how often the desk wins, what a rate rise costs, and where profit came from', () => {
    const { desk } = saved;
    const portfolio = { ...desk.portfolio, redemptionGain: 3, profits: [[MARKET, 12]] as const };
    const busy = { ...saved, desk: { ...desk, portfolio, contest: { taken: 400, won: 100 } } };
    const figures = paperFigures(busy);
    expect(figures.winRate).toBe(0.25);
    expect(figures.rateRisk).toBeCloseTo((510 * 23.5) / 365 / 100, 9);
    const text = renderStatus('normal', busy, desk.time);
    expect(text).toContain('won 25.00% of what was taken');
    expect(text).toContain('$3.00 early redemptions');
    expect(text).toContain('earned $12.00');
  });

  it('warns once the desk has been silent for an hour', () => {
    const { time } = saved.desk;
    expect(renderStatus('normal', saved, time + 600)).not.toContain('NOT UPDATING');
    expect(renderStatus('normal', saved, time + 2 * 3_600)).toContain('NOT UPDATING');
  });
});
