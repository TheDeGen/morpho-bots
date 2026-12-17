import type { KernelConfig } from '@repo/kernel';

import { layoutOf } from '@repo/engine/testing';
import { createLogger, gasLimitFor } from '@repo/kit';
import { describe, expect, it } from 'vitest';

import { SettingsMismatchError } from '../src/errors';
import { ROLLER_GRAPH } from '../src/graph';
import { rollerAccount, rollerKernel, rollerKernelConfig, rollFees } from '../src/kernel';
import { replayGraph } from '../src/replay';
import { rollerSettings } from '../src/settings';
import { checkedConfig } from './fixtures';

const logger = createLogger('error', { env: {} });
const config = checkedConfig();
const account = rollerAccount(config);
const settings = rollerSettings(config, { account: account.address, runId: 'run' });

describe('rollerKernel', () => {
  it('builds from settings the config its live signer is bounded by', () => {
    const { live } = rollerKernel(settings, { config, account, logger });
    const data = ({ validators: _validators, feePolicy: _feePolicy, ...rest }: KernelConfig) =>
      rest;
    expect(data(rollerKernelConfig(settings))).toStrictEqual(data(live.config));
    expect(live.enrollment).toBe(settings.kernel.enrollment);
  });

  it('converts each block window from a time on Base', () => {
    const { maxEvidenceAgeBlocks, stuckBlocks, policy } = rollerKernelConfig(settings);
    expect({ maxEvidenceAgeBlocks, stuckBlocks, targets: policy.targets }).toStrictEqual({
      maxEvidenceAgeBlocks: 250,
      stuckBlocks: 40,
      targets: settings.deployments.map(({ address }) => address),
    });
  });

  it('refuses an account or a chain its settings do not record', () => {
    const other = rollerAccount({ privateKey: `0x${'22'.repeat(32)}` });
    expect(() => rollerKernel(settings, { config, account: other, logger })).toThrow(
      new SettingsMismatchError('account'),
    );
    expect(() => rollerKernel({ ...settings, chainId: 1 }, { config, account, logger })).toThrow(
      new SettingsMismatchError('chainId'),
    );
  });
});

describe('rollFees', () => {
  const GWEI = 1_000_000_000n;
  const estimatedGas = 100_000n;
  const tight = {
    ...settings,
    kernel: { ...settings.kernel, maxFeePerGasWei: 100n * GWEI, maxSpendWei: 10n ** 18n },
  };
  const gasLimit = gasLimitFor(estimatedGas, tight.kernel.maxGasLimit);
  const budget = (gasLimit * 5n * GWEI) / 2n;
  const quote = (tip: bigint | undefined) =>
    rollFees(tight, async () => ({ estimatedGas, baseFeePerGas: GWEI, l1Data: 0n, tip }))(
      account.address,
      '0x',
    );

  it("quotes with the signer's market tip, so a tight budget the signer could fund still passes", async () => {
    const { firstBid } = await quote(GWEI / 100n);
    expect(firstBid(budget).gas).toBe(gasLimit);
  });

  it('without a market tip, assumes the largest first tip, as the signer then does', async () => {
    const { firstBid } = await quote(undefined);
    expect(firstBid(budget).gas).toBeLessThan(gasLimit);
  });
});

describe('replayGraph', () => {
  it("ticks the kernel's clock at the live run's interval", () => {
    const { live } = rollerKernel(settings, { config, account, logger });
    const replayed = replayGraph({ graph: ROLLER_GRAPH, run: settings.runId, settings });
    const tick = [...layoutOf(replayed).nodes.values()].find((node) => node.id === 'kernel.tick');
    expect(tick?.clock?.everyMs).toBe(live.pollMs);
  });
});
