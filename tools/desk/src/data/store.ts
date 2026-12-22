import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';

import type { Dataset } from './types';

import { DeskDatasetError } from '../errors';

const PARTS = ['markets', 'trades', 'offers', 'badDebt', 'cash', 'blue'] as const;

const partFile = (directory: string, part: string) => path.join(directory, `${part}.ndjson.gz`);

/** Writes a dataset as one gzipped JSON Lines file per part. */
export const saveDataset = async (directory: string, dataset: Dataset) => {
  await mkdir(directory, { recursive: true });
  await Promise.all(
    PARTS.map((part) =>
      writeFile(
        partFile(directory, part),
        gzipSync(dataset[part].map((row) => JSON.stringify(row)).join('\n')),
      ),
    ),
  );
  await writeFile(
    path.join(directory, 'meta.json'),
    JSON.stringify({ asOf: dataset.asOf, unread: dataset.unread }),
  );
};

const readPart = async <Row>(directory: string, part: (typeof PARTS)[number]) => {
  const text = gunzipSync(await readFile(partFile(directory, part))).toString('utf8');
  return text === '' ? [] : text.split('\n').map((line) => JSON.parse(line) as Row);
};

/** Reads a dataset {@link saveDataset} wrote. @throws DeskDatasetError when a part is missing or malformed. */
export const loadDataset = async (directory: string): Promise<Dataset> => {
  try {
    const meta = JSON.parse(await readFile(path.join(directory, 'meta.json'), 'utf8')) as {
      asOf: number;
      unread: Dataset['unread'];
    };
    const [markets, trades, offers, badDebt, cash, blue] = await Promise.all([
      readPart<Dataset['markets'][number]>(directory, 'markets'),
      readPart<Dataset['trades'][number]>(directory, 'trades'),
      readPart<Dataset['offers'][number]>(directory, 'offers'),
      readPart<Dataset['badDebt'][number]>(directory, 'badDebt'),
      readPart<Dataset['cash'][number]>(directory, 'cash'),
      readPart<Dataset['blue'][number]>(directory, 'blue'),
    ]);
    return { ...meta, markets, trades, offers, badDebt, cash, blue };
  } catch (error) {
    throw new DeskDatasetError(`no readable dataset in ${directory}; run collect first`, {
      cause: error,
    });
  }
};
