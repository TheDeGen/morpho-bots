import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

import { applySettings, runCli } from '../src/cli';
import { loadDataset, saveDataset } from '../src/data/store';
import { DEFAULT_CONFIG } from '../src/domain/strategy';
import { DeskDatasetError, DeskUsageError } from '../src/errors';
import { dataset, offerRecord, tradeRecord } from './fixtures';

const newDirectory = () => mkdtemp(path.join(tmpdir(), 'desk-'));

describe('applySettings', () => {
  it('overrides the defaults', () => {
    expect(applySettings(['lendingEdge=0.02'])).toEqual({ ...DEFAULT_CONFIG, lendingEdge: 0.02 });
  });

  it.each(['unknown=1', 'lendingEdge=', 'lendingEdge=high', 'toString=1'])(
    'rejects %s',
    (setting) => {
      expect(() => applySettings([setting])).toThrow(DeskUsageError);
    },
  );
});

describe('runCli', () => {
  it.each([[[]], [['backtest']], [['trade', 'x']], [['backtest', 'x', '--from', 'soon']]])(
    'rejects %j',
    async (args) => {
      await expect(runCli(args)).rejects.toThrow(DeskUsageError);
    },
  );
});

describe('the dataset on disk', () => {
  it('reads back what was written', async () => {
    const directory = await newDirectory();
    const written = dataset({ offers: [offerRecord()], trades: [tradeRecord()] });
    await saveDataset(directory, written);
    expect(await loadDataset(directory)).toEqual(written);
  });

  it('says when there is none', async () => {
    await expect(loadDataset(await newDirectory())).rejects.toThrow(DeskDatasetError);
  });
});
