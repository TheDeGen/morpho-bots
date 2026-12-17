import type { Runner, RunnerOptions } from '@repo/engine';
import type { KernelHead, ReportCommand } from '@repo/kernel';
import type { BotLogger } from '@repo/kit';
import type { Hex } from 'viem';

import { DETERMINISTIC_DEPLOYMENT_PROXY, withLenses } from '@morpho-org/viem-dlc/solidity';
import { runIdAt } from '@repo/controller';
import { createRunner, DEFAULT_JOURNAL_IO_TIMEOUT_MS } from '@repo/engine';
import {
  assertContractDeployed,
  createBalanceMonitor,
  createDeploylessClient,
  createHttpTransport,
  createJournalFileSink,
  createHealthMeter,
  simulateCall,
  withLogging,
} from '@repo/kit';
import { tryCatch } from '@repo/utils';
import { join } from 'node:path';
import { getBalance, getBlock } from 'viem/actions';

import type { CheckedConfig } from './config';
import type { RollerDeps } from './graph';
import type { ReportBlock } from './maturity-reports';
import type { RollerSettings } from './settings';

import { lenses } from '../generated/lenses.js';
import { createConfigsClient, readConfigs } from './discovery/configs';
import { createListedMarkets, createRollsSource } from './discovery/morpho-api';
import { ReportConfigsError } from './errors';
import { declareRoller, ROLLER_GRAPH } from './graph';
import { chainFeeReads, rollerAccount, rollerKernel } from './kernel';
import { blockBeforeOn } from './maturity-reports';
import { readPositions } from './positions';
import { createScreener, isSanctionedOn, sanctionsOracleClient } from './screening';
import { rollerSettings } from './settings';
import { readMaturities } from './sources';

/** Runs the roller until its kernel stops; finalizes `journal` if the graph or runner cannot be created. */
export const startRoller = async (
  settings: RollerSettings,
  options: RollerDeps & { now?: () => number; journal: NonNullable<RunnerOptions['journal']> },
) => {
  const now = options.now ?? Date.now;
  const { journal } = options;
  let runner: Runner;
  let nodes: Omit<ReturnType<typeof declareRoller>, 'graph'>;
  try {
    const { graph, ...declared } = declareRoller(settings, {
      ...options,
      kernel: { ...options.kernel, now },
    });
    nodes = declared;
    runner = createRunner(graph, {
      now,
      journal,
      meter: createHealthMeter({ logger: options.logger, kernel: declared.kernel.nodes }),
    });
  } catch (error) {
    const finalized = await tryCatch(
      journal.sink.finalize(
        AbortSignal.timeout(journal.ioTimeoutMs ?? DEFAULT_JOURNAL_IO_TIMEOUT_MS),
        { clean: false },
      ),
    );
    throw finalized.error
      ? new AggregateError(
          [error, finalized.error],
          'the graph or runner was not created and its journal did not finalize',
        )
      : error;
  }
  try {
    await nodes.kernel.start(runner);
  } catch (error) {
    const abandoned = await tryCatch(runner.abandon());
    throw abandoned.error
      ? new AggregateError(
          [error, abandoned.error],
          'the kernel did not start and the runner did not abandon',
        )
      : error;
  }
  return {
    runner,
    nodes,
    stop: () => runner.push(nodes.kernel.nodes.requests, { type: 'Stop' }),
    stopped: runner.stopped as Promise<ReportCommand>,
  };
};

const JOURNAL_CAPACITY_BYTES = 16 * 1024 * 1024;

const sources = (config: CheckedConfig, settings: RollerSettings, logger: BotLogger) => {
  const client = createDeploylessClient(config).extend(withLenses(lenses));
  const configsClient = createConfigsClient({
    chain: config.chain,
    transport: createHttpTransport(config.endpoints),
  });
  const readLens = (inputs: Parameters<typeof readPositions>[1], blockHash: Hex) =>
    withLogging(() => readPositions(client, inputs, blockHash), {
      logger: logger.layer,
      lens: 'roller',
    });
  const scan = (head: Readonly<{ number: number; hash: Hex }>) =>
    readConfigs(configsClient, {
      deployments: settings.deployments,
      blueMarkets: settings.blueMarkets,
      borrowers: settings.borrowers,
      head,
    });
  return {
    client,
    configs: {
      scan: (head: KernelHead) => scan({ number: head.number, hash: head.hash as Hex }),
      maturities: readMaturities(client, settings.midnight),
      listed: createListedMarkets({
        apiUrl: config.morphoApiUrl,
        apiKey: config.morphoApiKey,
        chainId: settings.chainId,
        maxAgeMs: settings.listingMaxAgeMs,
      }),
    },
    readLens,
    reports: {
      blockBefore: blockBeforeOn(client),
      finalized: async () => Number((await getBlock(client, { blockTag: 'finalized' })).number),
      configsAt: async (block: ReportBlock) => {
        const read = await scan(block);
        if (read.coverage === 'failed') throw new ReportConfigsError(read.reason);
        return read.configs;
      },
      readLens,
      rolls: createRollsSource({
        apiUrl: config.morphoApiUrl,
        apiKey: config.morphoApiKey,
        borrowers: settings.borrowers,
      }),
    },
  };
};

export const startRollerBot = async (
  config: CheckedConfig,
  logger: BotLogger,
  {
    now = Date.now,
    maxReservations,
    screen = createScreener({
      clientId: config.screening.clientId,
      clientSecret: config.screening.clientSecret,
      policyId: config.screening.policyId,
      blocklist: config.screening.blocklist,
      isSanctioned: isSanctionedOn(sanctionsOracleClient(config.screening.mainnetRpcUrl)),
    }),
  }: Readonly<{ now?: () => number; maxReservations?: number; screen?: RollerDeps['screen'] }> = {},
) => {
  const account = rollerAccount(config);
  const eoa = account.address;
  const recorded = rollerSettings(config, { account: eoa, runId: runIdAt(now()) });
  const settings = maxReservations === undefined ? recorded : { ...recorded, maxReservations };
  logger.info('roller.account', { roller: eoa });
  const read = sources(config, settings, logger);
  await assertContractDeployed(read.client, DETERMINISTIC_DEPLOYMENT_PROXY, {
    label: 'deterministic deployment proxy',
    hint: 'the positions lens is created through it inside every read',
  });
  const balanceMonitor = createBalanceMonitor({
    address: eoa,
    read: () => getBalance(read.client, { address: eoa }),
    logger,
    chain: config.chain,
  });
  const kernel = rollerKernel(settings, { config, account, logger });
  const journal = await createJournalFileSink({
    directory: join(config.kernel.stateDirectory, 'journal'),
    graph: ROLLER_GRAPH,
    build: config.kernel.journal.build,
    capacityBytes: JOURNAL_CAPACITY_BYTES,
    runCapBytes: config.kernel.journal.runCapBytes,
    runId: settings.runId,
    settings,
  });
  logger.info('journal.pruned', journal.pruned);
  const running = await startRoller(settings, {
    journal: journal.journal,
    kernel: kernel.live,
    configs: read.configs,
    positions: {
      readLens: (inputs, head) => read.readLens(inputs, head.hash as Hex),
      headTime: async (head) =>
        (await getBlock(read.client, { blockHash: head.hash as Hex })).timestamp,
      onHead: (head) => void balanceMonitor.maybeLog(BigInt(head.number)),
    },
    reports: read.reports,
    simulate: (to, data) => simulateCall(read.client, { eoa, to, data }),
    readFees: chainFeeReads(read.client, config.chain),
    screen,
    logger,
    now,
  });
  return { ...running, account: eoa, runCapReached: journal.runCapReached };
};
