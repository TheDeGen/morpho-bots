import type { KernelHostOptions } from '@repo/kernel';
import type { Logger } from '@repo/kit';
import type { Address } from 'viem';

import { defineBot, logBackoff, logTasks, tasks } from '@repo/controller';
import { GraphDefinitionError, lane } from '@repo/engine';

import type { FeeReads } from './kernel';
import type { ReportDeps } from './maturity-reports';
import type { PrepareDeps } from './prepare';
import type { ScreenResult } from './screening';
import type { RollerSettings } from './settings';
import type { ConfigsDeps, PositionsDeps } from './sources';

import { PREPARE_TIMEOUT_MS, rollerKernelConfig, rollFees } from './kernel';
import { declareReports, reportLeads } from './maturity-reports';
import { createRollPreparer } from './prepare';
import { createReporter } from './report';
import { rollPlanOf, rollTask } from './roll';
import { createCachedScreener } from './screening';
import { parseRollerSettings } from './settings';
import { readConfigsAt, readPositionsAt } from './sources';

/** Position reads queued behind the one in flight; a read for a head the kernel has passed is skipped. */
const POSITIONS_QUEUE = 16;
const PREPARE_QUEUE = 64;
const SIMULATIONS = 4;
export const ROLLER_GRAPH = 'roller';

/** What the roller reaches outside its graph; a replay runs none of it. */
export type RollerDeps = Readonly<{
  /** The kernel's chain, ledger and effects; its config and enrollment come from the settings. */
  kernel: Omit<KernelHostOptions, 'config' | 'enrollment' | 'requests' | 'facts' | 'onActivity'>;
  configs: Omit<ConfigsDeps, 'logger'>;
  positions: Omit<PositionsDeps, 'lead' | 'logger'>;
  reports: Omit<ReportDeps, 'account' | 'leads' | 'minDebts' | 'logger'>;
  simulate: PrepareDeps['simulate'];
  readFees: FeeReads;
  /** Screens a borrower; never throws, and answers `unknown` when neither source does. */
  screen: (user: Address) => Promise<ScreenResult>;
  logger: Logger;
}>;

type Declared = Readonly<{ settings: RollerSettings; deps: RollerDeps }>;

const checkTiming = ({ configsEveryMs, configsValidMs }: RollerSettings['timing']) => {
  if (configsValidMs <= configsEveryMs)
    throw new GraphDefinitionError('configs need a validForMs above their cadence');
};

/**
 * A position's fact is the roll it wants ({@link rollPlanOf}), so it holds while its debt, config and
 * markets do; Blue's liquidity only gates whether it is present.
 */
const declare = defineBot(ROLLER_GRAPH, (b, { settings, deps }: Declared) => {
  checkTiming(settings.timing);
  const { logger } = deps;
  const { timing } = settings;
  const policy = { lead: BigInt(settings.schedule.leadSeconds), minDebts: settings.minDebts };
  const reporter = createReporter(logger, policy);
  const kernel = b.kernel({
    ...deps.kernel,
    config: rollerKernelConfig(settings),
    enrollment: settings.kernel.enrollment,
    onActivity: reporter.reportActivity,
  });
  const configs = b.source('scan', {
    level: 'configs',
    at: { everyMs: timing.configsEveryMs },
    queue: 1,
    validForMs: timing.configsValidMs,
    logger,
    read: readConfigsAt({ ...deps.configs, logger }),
  });
  const positions = b.source('lens', {
    level: 'positions',
    at: 'head',
    queue: POSITIONS_QUEUE,
    validForMs: timing.positionsValidMs,
    samples: { configs: configs.level },
    logger,
    read: readPositionsAt({ ...deps.positions, lead: policy.lead, logger }),
  });
  const rollable = b.fact('positions.rollable', {
    over: positions.level,
    project: ({ value, read }) => rollPlanOf(value, read.basis, policy),
  });
  const candidates = b.derive('rolls.candidates', {
    over: rollable,
    project: ({ value: { debt } }) => ({ debt }),
  });
  const rolls = tasks.each(b, 'rolls', {
    kernel,
    candidates,
    facts: rollable,
    inputs: rollable,
    runId: settings.runId,
    maxReservations: settings.maxReservations,
    backoff: settings.backoff,
    policy: rollTask,
    prepare: {
      lane: lane('simulation', { concurrency: SIMULATIONS, queue: PREPARE_QUEUE }),
      timeoutMs: PREPARE_TIMEOUT_MS,
      handle: createRollPreparer({
        simulate: deps.simulate,
        feesFor: rollFees(settings, deps.readFees),
        maxSpendWei: settings.kernel.maxSpendWei,
        screener: createCachedScreener(deps.screen, { now: deps.kernel.now ?? Date.now, logger }),
        logger,
      }),
    },
  });
  b.raw((g) =>
    declareReports(g, {
      configs: configs.level,
      everyMs: timing.reportsEveryMs,
      deps: {
        ...deps.reports,
        account: settings.account,
        leads: reportLeads(settings.schedule),
        minDebts: settings.minDebts,
        logger,
      },
    }),
  );
  b.sink('rolls.log', {
    finishOnStop: true,
    on: { positions: positions.writes, acts: rolls.events, backoff: rolls.backoff.events },
    samples: { positions: positions.level },
    handle: ({ from, value }, samples) => {
      if (from === 'positions') return reporter.reportPositions(samples.positions());
      if (from === 'acts') return logTasks(logger, value);
      logBackoff(logger, value);
    },
  });
  return {
    kernel,
    configs: configs.level,
    positions: positions.level,
    rollable,
    candidates,
    rolls,
  };
});

/**
 * Builds the roller from its settings, validated here, so a live run and a replay of its journal
 * build the same graph.
 * @throws InvalidSettingsError, or GraphDefinitionError for a graph the engine refuses.
 */
export const declareRoller = (settings: RollerSettings, deps: RollerDeps) =>
  declare({ settings: parseRollerSettings(settings), deps });
