import path from 'node:path';
import { parseArgs } from 'node:util';
import { z } from 'zod';

import { backtest, CAUTIOUS_RULES, DEFAULT_RULES } from './backtest/engine';
import { prepareReplay } from './backtest/replay';
import { renderReport } from './backtest/report';
import { collect } from './data/collect';
import { loadDataset, saveDataset } from './data/store';
import { DEFAULT_CONFIG, deskStrategy } from './domain/strategy';
import { DeskDatasetError, DeskUsageError } from './errors';
import { paperTrade } from './paper/paper';
import { loadState } from './paper/state';
import { renderStatus } from './paper/status';

const USAGE = [
  'Usage:',
  '  desk collect DIRECTORY',
  '  desk backtest DIRECTORY --from DATE --to DATE [--capital N] [--interval S] [--cautious] [--set KEY=N]',
  '  desk paper DIRECTORY [--capital N] [--interval S] [--rounds N] [--cautious] [--set KEY=N]',
  '  desk status DIRECTORY...',
].join('\n');

const log = (line: string) => console.log(line);

const day = z.iso.date().transform((text) => Date.parse(text) / 1000);
const optionsSchema = z.object({
  capital: z.coerce.number().positive().default(DEFAULT_RULES.capital),
  interval: z.coerce.number().min(60).default(300),
  rounds: z.coerce.number().int().positive().optional(),
  from: day.optional(),
  to: day.optional(),
  cautious: z.boolean().default(false),
  set: z.array(z.string()).default([]),
});

/** Applies `KEY=N` settings over the defaults. @throws DeskUsageError for an unknown key or a malformed number. */
export const applySettings = (settings: readonly string[]) => {
  const config = { ...DEFAULT_CONFIG };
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
        cautious: { type: 'boolean' },
        set: { type: 'string', multiple: true },
      },
    });
    return { options: optionsSchema.parse(values), positionals };
  } catch (error) {
    throw new DeskUsageError(USAGE, { cause: error });
  }
};

type Options = z.infer<typeof optionsSchema>;

const rulesOf = ({ cautious, capital }: Options) => ({
  ...(cautious ? CAUTIOUS_RULES : DEFAULT_RULES),
  capital,
});

const runBacktest = async (directory: string, options: Options) => {
  const { from: start, to, interval, capital } = options;
  if (start === undefined || to === undefined) throw new DeskUsageError(USAGE);
  const dataset = await loadDataset(directory);
  const end = Math.min(to, dataset.asOf);
  const replay = prepareReplay(dataset, { start, end, interval, unreplacedLife: 3_600 });
  const strategy = deskStrategy(applySettings(options.set));
  const result = backtest(replay, strategy, rulesOf(options));
  log(renderReport(result, { start, end, capital }));
};

const runPaper = (directory: string, options: Options) => {
  const { interval, rounds } = options;
  const config = applySettings(options.set);
  const rules = rulesOf(options);
  const limit = rounds === undefined ? {} : { rounds };
  return paperTrade({ directory, config, rules, interval, log, ...limit });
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
  if (directory === undefined) throw new DeskUsageError(USAGE);
  if (command === 'collect') {
    await saveDataset(directory, await collect(log));
  } else if (command === 'backtest') {
    await runBacktest(directory, options);
  } else if (command === 'paper') {
    await runPaper(directory, options);
  } else if (command === 'status') {
    await showStatus([directory, ...others]);
  } else {
    throw new DeskUsageError(USAGE);
  }
};
