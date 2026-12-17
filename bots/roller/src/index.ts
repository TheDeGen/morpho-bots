import {
  createDeploylessClient,
  createHeartbeatMonitor,
  createLogger,
  startupErrorLine,
} from '@repo/kit';

import { checkRpcChains, checkSetup, loadConfig } from './config';
import { InvalidConfigError, SetupMismatchError } from './errors';
import { startRollerBot } from './run';
import { checkSanctionsOracleAtStart, sanctionsOracleClient } from './screening';
import { superviseKernelBot } from './supervise';

async function main() {
  const config = loadConfig();
  const logger = createLogger(config.logLevel, {
    context: {
      bot: 'roller',
      chainId: config.chainId,
      ...config.kernel.journal.build,
    },
  });
  logger.info('startup', {
    chainId: config.chainId,
    midnight: config.midnight,
    blue: config.blue,
    deployments: config.deployments.map(({ address }) => address),
    blueMarkets: config.blueMarkets,
    ...(config.borrowers && { scopedBorrowers: config.borrowers.length }),
  });
  if (config.borrowers) logger.debug('startup.borrowers', { borrowers: config.borrowers });
  const answered = await checkRpcChains(config, logger);
  const checked = await checkSetup(createDeploylessClient(answered), answered);
  await checkSanctionsOracleAtStart(sanctionsOracleClient(config.screening.mainnetRpcUrl), logger);
  logger.info('deployments.located', {
    deployments: checked.deployments.map(({ address, fromBlock }) => ({ address, fromBlock })),
  });
  using heartbeatMonitor = createHeartbeatMonitor({
    url: process.env.BETTERSTACK_HEARTBEAT_URL,
    logger,
  });
  void heartbeatMonitor.start();
  const bot = await startRollerBot(checked, logger);
  process.exitCode = await superviseKernelBot(bot, bot.runCapReached, logger);
}

main().catch((error) => {
  console.error(
    startupErrorLine(error, [
      [InvalidConfigError, 'invalid_config'],
      [SetupMismatchError, 'setup_mismatch'],
    ]),
  );
  process.exitCode = 1;
});
