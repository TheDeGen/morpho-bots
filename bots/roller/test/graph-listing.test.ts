import { describeGraph } from '@repo/engine';
import { graphMarkdown } from '@repo/engine/testing';
import { createLogger } from '@repo/kit';
import { describe, expect, it } from 'vitest';

import { declareRoller } from '../src/graph';
import { rollerAccount, rollerKernel } from '../src/kernel';
import { rollerSettings } from '../src/settings';
import { checkedConfig } from './fixtures';

const unused = () => {
  throw new Error('declaring the graph runs nothing');
};

/**
 * The graph `src/run.ts` starts, from the settings it records for Base's environment, with its reads
 * and callbacks stubbed.
 */
const declared = () => {
  const config = checkedConfig();
  const account = rollerAccount(config);
  const settings = rollerSettings(config, { account: account.address, runId: 'run' });
  const logger = createLogger('error', { env: {} });
  return declareRoller(settings, {
    kernel: rollerKernel(settings, { config, account, logger }).live,
    configs: { scan: unused, maturities: unused, listed: unused },
    positions: { readLens: unused, headTime: unused, onHead: unused },
    reports: {
      blockBefore: unused,
      finalized: unused,
      configsAt: unused,
      readLens: unused,
      rolls: unused,
    },
    simulate: unused,
    readFees: unused,
    screen: unused,
    logger,
  }).graph;
};

describe('the roller graph', () => {
  it('is the one GRAPH.md lists', async () => {
    await expect(
      graphMarkdown(describeGraph(declared()), {
        declaration: './src/graph.ts',
        fixture: './test/graph-listing.test.ts',
        spec: '../../framework/engine/SPEC.md',
      }),
    ).toMatchFileSnapshot('../GRAPH.md');
  });
});
