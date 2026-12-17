import type { Keyed } from '@repo/engine';
import type { KernelActivity } from '@repo/kernel';
import type { Logger } from '@repo/kit';

import { parseIntentId } from '@repo/controller';
import { createTxReporter } from '@repo/kit';

import type { PositionReading } from './roll';
import type { RollPolicy, SkipReason } from './rollable';

import { decide } from './roll';

/** A reason that should not happen to a position the configs source scoped in reads as a warning. */
const LEVEL_BY_REASON: Readonly<Record<SkipReason, 'debug' | 'info' | 'warn'>> = {
  unread: 'warn',
  outside_lead: 'debug',
  no_debt: 'debug',
  below_floor: 'info',
  config_disabled: 'info',
  window_closed: 'info',
  unauthorized: 'warn',
  no_collateral: 'info',
  multi_collateral: 'warn',
  collateral_mismatch: 'warn',
  loan_mismatch: 'warn',
  locked: 'warn',
  blue_illiquid: 'warn',
};

/** Logs a position's decision only when it changes, and each kernel transaction via {@link createTxReporter}. */
export const createReporter = (logger: Logger, policy: RollPolicy) => {
  const lastLabel = new Map<string, string>();

  const reportPositions = (positions: Keyed<PositionReading>) => {
    const seen = new Set<string>();
    for (const [key, record] of Object.entries(positions.keys)) {
      if (record.status !== 'present') continue;
      seen.add(key);
      const decision = decide(record.value, record.basis, policy);
      const label = decision.rollable ? 'rollable' : decision.reason;
      if (lastLabel.get(key) === label) continue;
      lastLabel.set(key, label);
      if (!decision.rollable)
        logger[LEVEL_BY_REASON[decision.reason]]('roll.skipped', {
          id: key,
          midnightId: record.value.midnightId,
          user: record.value.user,
          reason: decision.reason,
        });
    }
    for (const key of lastLabel.keys()) if (!seen.has(key)) lastLabel.delete(key);
  };

  const txReporter = createTxReporter({
    logger,
    reportNotSent: (fields) => logger.warn('roll.not_sent', fields),
  });
  const reportActivity = (transition: readonly KernelActivity[]) => {
    txReporter(transition);
    for (const activity of transition)
      if (activity.type === 'sent' && activity.kind === 'step' && activity.status === 'accepted')
        logger.info('roll.sent', {
          id: parseIntentId(activity.intentId)?.key ?? activity.intentId,
          intentId: activity.intentId,
          nonce: activity.nonce,
          txHash: activity.hash,
        });
  };

  return { reportPositions, reportActivity };
};
