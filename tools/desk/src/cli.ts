import {
  CONFIGS,
  deskStrategy,
  fairRate,
  readCredit,
  readFloating,
  readMarkets,
  readTakes,
} from '@repo/fixed-income';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { getAddress, isAddress } from 'viem';
import { z } from 'zod';

import { measureCapture, measureResponse } from './backtest/calibrate';
import { backtest, RIVALS } from './backtest/engine';
import { prepareReplay } from './backtest/replay';
import { renderReport } from './backtest/report';
import { middleAndWorst, walkForward } from './backtest/walk-forward';
import { collect, readDamaged } from './data/collect';
import { loadDataset, saveDataset } from './data/store';
import { DeskDatasetError, DeskUsageError } from './errors';
import { paperTrade } from './paper/paper';
import { loadState } from './paper/state';
import { renderStatus } from './paper/status';
import { pilotConfig, pilotMarkets } from './pilot/config';
import { scan } from './scan/scan';

const USAGE = [
  'Usage:',
  '  desk collect DIRECTORY',
  '  desk backtest DIRECTORY --from DATE --to DATE [--capital N] [--interval S] [--rivals CASE] [--strategy NAME] [--set KEY=N]',
  '  desk calibrate DIRECTORY',
  '  desk evaluate DIRECTORY --from DATE --to DATE [--strategy NAME] [--set KEY=N]',
  '  desk paper DIRECTORY [--capital N] [--interval S] [--rounds N] [--rivals CASE] [--strategy NAME] [--set KEY=N]',
  '  desk pilot MAKER_ADDRESS [--capital N]',
  '  desk scan [--capital N]',
  '  desk status DIRECTORY...',
  'CASE is passive, measured, active or cautious. NAME is baseline or demand.',
].join('\n');

const WEEK = 7 * 86_400;
/** The quoter refuses its `competitive` strategy above this many USDC. */
const PILOT_LIMIT = 1_000;

const percent = (value: number) => `${(value * 100).toFixed(1)}%`;
const dollars = (value: number) => `$${value.toFixed(2)}`;
const log = (line: string) => console.log(line);

const day = z.iso.date().transform((text) => Date.parse(text) / 1000);
const optionsSchema = z.object({
  capital: z.coerce.number().positive().default(RIVALS.measured.capital),
  interval: z.coerce.number().min(60).default(300),
  rounds: z.coerce.number().int().positive().optional(),
  from: day.optional(),
  to: day.optional(),
  rivals: z.enum(['passive', 'measured', 'active', 'cautious']).default('measured'),
  strategy: z.enum(['baseline', 'demand']).default('demand'),
  set: z.array(z.string()).default([]),
});

/** Applies `KEY=N` settings over a strategy's own. @throws DeskUsageError for an unknown key or a malformed number. */
export const applySettings = (
  settings: readonly string[],
  strategy: keyof typeof CONFIGS = 'demand',
) => {
  const config = { ...CONFIGS[strategy] };
  for (const setting of settings) {
    const [key = '', text = ''] = setting.split('=');
    const value = Number(text);
    if (!Object.hasOwn(config, key) || text === '' || !Number.isFinite(value))
      throw new DeskUsageError(`unknown setting or malformed number: ${setting}`);
    config[key as keyof typeof config] = value;
  }
  return config;
};

const parse = (args: readonly string[]) => {
  const text = { type: 'string' } as const;
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        capital: text,
        interval: text,
        rounds: text,
        from: text,
        to: text,
        rivals: text,
        strategy: text,
        set: { type: 'string', multiple: true },
      },
    });
    return { options: optionsSchema.parse(values), positionals };
  } catch (error) {
    throw new DeskUsageError(USAGE, { cause: error });
  }
};

type Options = z.infer<typeof optionsSchema>;

const rulesOf = ({ rivals, capital }: Options) => ({ ...RIVALS[rivals], capital });

const runBacktest = async (directory: string, options: Options) => {
  const { from: start, to, interval, capital } = options;
  if (start === undefined || to === undefined) throw new DeskUsageError(USAGE);
  const dataset = await loadDataset(directory);
  const end = Math.min(to, dataset.asOf);
  const replay = prepareReplay(dataset, { start, end, interval, unreplacedLife: 3_600 });
  const strategy = deskStrategy(applySettings(options.set, options.strategy));
  const result = backtest(replay, strategy, rulesOf(options));
  log(renderReport(result, { start, end, capital }));
};

const runCalibrate = async (directory: string) => {
  const dataset = await loadDataset(directory);
  const capture = measureCapture(dataset);
  for (const side of ['buy', 'sell'] as const) {
    const { won, missed } = capture[side];
    log(
      `${side}: the best live offer won ${percent(won / (won + missed))} of ${Math.round(won + missed)} USDC`,
    );
    const minimumSize = 500;
    const responses = measureResponse(dataset, { makerBuys: side === 'buy', minimumSize });
    const volume = (maker: string) => capture.makers.get(`${maker}:${side}`)?.won ?? 0;
    const largest = [...responses].toSorted(([left], [right]) => volume(right) - volume(left));
    for (const [maker, seen] of largest.slice(0, 5))
      log(
        `  ${maker} beaten ${seen.beaten} times, answered ${percent(seen.answered / seen.beaten)} (moved anyway ${percent(seen.movedAnyway / Math.max(1, seen.controls))}), half within ${seen.medianDelay} s`,
      );
  }
};

/** Compares a strategy with the baseline, fold by fold, under each rival case. */
const runEvaluate = async (directory: string, options: Options) => {
  const { from: start, to, capital } = options;
  if (start === undefined || to === undefined) throw new DeskUsageError(USAGE);
  const dataset = await loadDataset(directory);
  const period = { start, end: Math.min(to, dataset.asOf), interval: 900, unreplacedLife: 3_600 };
  const replay = prepareReplay(dataset, period);
  const variants = [
    { name: 'baseline', strategy: deskStrategy(CONFIGS.baseline) },
    {
      name: options.strategy,
      strategy: deskStrategy(applySettings(options.set, options.strategy)),
    },
  ];
  log('Yearly return above Blue, over two-week periods after six weeks of training');
  for (const [name, rules] of Object.entries(RIVALS)) {
    const settings = { rules: { ...rules, capital }, training: 42, test: 14 };
    const folds = walkForward(replay, variants, settings);
    for (const [index, variant] of variants.entries()) {
      const values = folds.map((fold) => fold.excess[index]!);
      const { middle, worst } = middleAndWorst(values);
      const each = values.map((value) => percent(value)).join(' ');
      log(
        `${name}, ${variant.name}: middle ${percent(middle)}, worst ${percent(worst)}  [${each}]`,
      );
    }
  }
};

const runPaper = (directory: string, options: Options) => {
  const { interval, rounds } = options;
  const config = applySettings(options.set, options.strategy);
  const rules = rulesOf(options);
  const limit = rounds === undefined ? {} : { rounds };
  return paperTrade({ directory, config, rules, interval, log, ...limit });
};

/** Prints the quoter's configuration for a pilot in the Markets that traded most this week. */
const runPilot = async (maker: string, { capital }: Options) => {
  if (!isAddress(maker)) throw new DeskUsageError(`not an address: ${maker}`);
  if (capital > PILOT_LIMIT)
    throw new DeskUsageError(`a pilot may hold at most ${PILOT_LIMIT} USDC; pass --capital`);
  const now = Math.floor(Date.now() / 1000) - 60;
  const all = await readMarkets();
  const open = all.filter((market) => market.listed && market.maturity > now);
  const [takes, held, damaged] = await Promise.all([
    readTakes(open, now - WEEK, now),
    readCredit(getAddress(maker)),
    readDamaged(open),
  ]);
  const markets = pilotMarkets(all, { takes, held, damaged, now });
  if (markets.lending.length < 2)
    throw new DeskUsageError('fewer than two Markets traded this week');
  log(pilotConfig(markets, { maker: getAddress(maker), capital, now }));
};

const runScan = async ({ capital, strategy }: Options) => {
  const now = Math.floor(Date.now() / 1000);
  const floating = await readFloating();
  const fair = (seconds: number) => fairRate(floating, CONFIGS[strategy], seconds);
  const { findings, books } = await scan({ now, capital, gas: 0.05, fair });
  log(`${findings.length} findings in ${books} books, best first`);
  for (const item of findings.slice(0, 20))
    log(
      `${dollars(item.gain).padStart(9)}  ${item.kind.padEnd(10)}  ${percent(item.rate).padStart(6)}  ${dollars(item.dollars)} ${item.token} on chain ${item.chainId}  ${item.market.slice(0, 10)}`,
    );
};

const showStatus = async (directories: readonly string[]) => {
  for (const directory of directories) {
    const saved = await loadState(directory);
    if (!saved) throw new DeskDatasetError(`no paper desk in ${directory} yet`);
    log(renderStatus(path.basename(directory), saved, Math.floor(Date.now() / 1000)));
  }
};

/** Runs one command. @throws DeskUsageError when the command or an option is wrong. */
export const runCli = async (args: readonly string[]) => {
  const { options, positionals } = parse(args);
  const [command, directory, ...others] = positionals;
  if (command === 'scan') {
    await runScan(options);
    return;
  }
  if (directory === undefined) throw new DeskUsageError(USAGE);
  if (command === 'pilot') {
    await runPilot(directory, options);
  } else if (command === 'collect') {
    await saveDataset(directory, await collect(log));
  } else if (command === 'backtest') {
    await runBacktest(directory, options);
  } else if (command === 'calibrate') {
    await runCalibrate(directory);
  } else if (command === 'evaluate') {
    await runEvaluate(directory, options);
  } else if (command === 'paper') {
    await runPaper(directory, options);
  } else if (command === 'status') {
    await showStatus([directory, ...others]);
  } else {
    throw new DeskUsageError(USAGE);
  }
};
