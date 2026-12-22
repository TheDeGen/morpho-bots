import type { FlowState, MarketRecord, RepaidCashState } from '@repo/fixed-income';

import { appendFile, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import type { DeskState } from '../domain/desk';
import type { Opportunity } from '../scan/opportunities';

import { DeskDatasetError } from '../errors';

/** A mispriced offer, with when it was first seen and the most it was worth. */
type Find = Pick<Opportunity, 'market' | 'kind' | 'gain'> & { t: number };

const FINDS_KEPT = 50;
const FINDS_SECONDS = 30 * 86_400;

/** Adds what a round found, counting an offer that stays in the book once. */
export const rememberFinds = (known: readonly Find[], found: readonly Opportunity[], t: number) => {
  const finds = new Map(
    known
      .filter((find) => find.t > t - FINDS_SECONDS)
      .map((find): [string, Find] => [`${find.market}:${find.kind}`, find]),
  );
  for (const { market, kind, gain } of found) {
    const seen = finds.get(`${market}:${kind}`);
    if (!seen) finds.set(`${market}:${kind}`, { t, market, kind, gain });
    else if (gain > seen.gain) finds.set(`${market}:${kind}`, { ...seen, gain });
  }
  return [...finds.values()].toSorted((left, right) => right.gain - left.gain).slice(0, FINDS_KEPT);
};

/** What a paper desk keeps between runs. */
export type Saved = {
  started: number;
  /** Capital the desk started with. */
  capital: number;
  /** What the starting capital would be worth had it stayed in Blue. */
  benchmark: number;
  desk: DeskState;
  /** Mispriced offers seen in the last month, best first. */
  finds?: readonly Find[];
  /** Recent flow, absent in a state saved before the desk kept it. */
  flow?: FlowState;
  /** Repaid cash, absent in a state saved before the desk redeemed early. */
  cash?: RepaidCashState;
  /** Markets the desk has seen, so that a loan outlives its Market's listing. */
  markets: readonly MarketRecord[];
};

const stateFile = (directory: string) => path.join(directory, 'state.json');

const isMissing = (error: unknown) =>
  error instanceof Error && 'code' in error && error.code === 'ENOENT';

/** Reads the saved desk, absent before its first round. @throws DeskDatasetError when it is damaged. */
export const loadState = async (directory: string): Promise<Saved | undefined> => {
  const file = stateFile(directory);
  try {
    return JSON.parse(await readFile(file, 'utf8')) as Saved;
  } catch (error) {
    if (isMissing(error)) return undefined;
    throw new DeskDatasetError(`unreadable paper state: ${file}`, { cause: error });
  }
};

/** Replaces the saved desk in one step, so a crash can't leave half of it. */
export const saveState = async (directory: string, saved: Saved) => {
  const file = stateFile(directory);
  await writeFile(`${file}.next`, JSON.stringify(saved));
  await rename(`${file}.next`, file);
};

/**
 * Appends one entry to that UTC day's journal.
 * @remarks Each line is its own gzip member, which `zcat` reads as one file.
 */
export const appendJournal = (directory: string, time: number, entry: object) => {
  const day = new Date(time * 1000).toISOString().slice(0, 10);
  const line = `${JSON.stringify({ t: time, ...entry })}\n`;
  return appendFile(path.join(directory, `journal-${day}.ndjson.gz`), gzipSync(line));
};
