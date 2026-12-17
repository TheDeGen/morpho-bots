import type { PrepareOutcome, PrepareRequest } from '@repo/controller';
import type { Logger, SimulateResult } from '@repo/kit';
import type { Address, Hex } from 'viem';

import { bigintMin, tryCatch } from '@repo/utils';

import type { RollPlan } from './roll';
import type { createCachedScreener } from './screening';

import { chainMs, encodeRoll } from './roll';

export type PrepareDeps = Readonly<{
  simulate: (to: Address, data: Hex) => Promise<SimulateResult>;
  /**
   * What sending `data` to `to` takes: `l1Data`, an OP-stack chain's data fee charged beside gas,
   * and the first bid the kernel signs under a spend bound (`firstBid` in `@repo/kit`).
   */
  feesFor: (
    to: Address,
    data: Hex,
  ) => Promise<
    Readonly<{
      l1Data: bigint;
      baseFee: bigint;
      gasLimit: bigint;
      firstBid: (spendWei: bigint) => Readonly<{ maxFeePerGas: bigint; gas: bigint }>;
    }>
  >;
  /** The kernel's per-transaction spend ceiling, which a roll's L1 data fee comes out of. */
  maxSpendWei: bigint;
  screener: ReturnType<typeof createCachedScreener>;
  logger: Logger;
}>;

const decline = (reason: string): PrepareOutcome => ({ ok: false, reason, backoff: true });

/**
 * A borrower screening does not approve, or blocks while the roll prepares, a revert, or a first bid
 * the spend ceiling less the L1 data fee cannot fund, backs the position off. The act holds no later
 * than its config's `end`, the market's maturity or its approval's expiry, whichever is first.
 */
const prepareRoll = async (
  request: PrepareRequest<RollPlan>,
  deps: PrepareDeps,
): Promise<PrepareOutcome> => {
  const plan = request.input;
  const screened = await deps.screener.screen(plan.user);
  if (screened.verdict !== 'approved')
    return decline(screened.verdict === 'blocked' ? 'screened_out' : 'screening_unknown');
  const fields = { id: request.key, deployment: plan.deployment, debt: plan.debt };
  const data = encodeRoll(plan);
  const simulated = await deps.simulate(plan.deployment, data);
  if (simulated.status !== 'ok') {
    deps.logger.warn('roll.simulate_revert', fields);
    return decline('reverted');
  }
  const fees = await deps.feesFor(plan.deployment, data);
  const maxSpendWei = deps.maxSpendWei - fees.l1Data;
  const bid = fees.firstBid(maxSpendWei);
  if (maxSpendWei <= 0n || bid.gas < fees.gasLimit || bid.maxFeePerGas < fees.baseFee) {
    deps.logger.warn('roll.gas_unaffordable', {
      ...fields,
      l1DataWei: fees.l1Data,
      baseFee: fees.baseFee,
      gasLimit: fees.gasLimit,
    });
    return decline('gas_unaffordable');
  }
  if (deps.screener.blocked(plan.user)) return decline('screened_out');
  return {
    ok: true,
    validUntil: Math.min(
      chainMs(bigintMin(plan.config.end, plan.market.maturity)),
      screened.expiry,
    ),
    maxSpendWei,
    steps: [{ kind: 'tx', payload: { kind: 'tx', to: plan.deployment, data, value: 0n } }],
  };
};

/** {@link prepareRoll} as the family runs it: a throw is a failure that backs the position off. */
export const createRollPreparer =
  (deps: PrepareDeps) =>
  async (request: PrepareRequest<RollPlan>): Promise<PrepareOutcome> => {
    const answer = await tryCatch(prepareRoll(request, deps));
    if (!answer.error) return answer.data;
    deps.logger.warn('prepare.error', { id: request.key, reason: 'prepare_threw' });
    return decline('error');
  };
