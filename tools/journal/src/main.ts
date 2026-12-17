import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { main } from './cli';
import { loadReplayModule } from './replay-module';

const REPOSITORY = fileURLToPath(new URL('../../..', import.meta.url));

const git = (...args: string[]) =>
  execFileSync('git', args, { cwd: REPOSITORY, encoding: 'utf8' }).trim();

process.exitCode = await main(process.argv.slice(2), {
  load: loadReplayModule,
  checkout: () => ({
    revision: git('rev-parse', 'HEAD'),
    dirty: git('status', '--porcelain', '--untracked-files=no') !== '',
  }),
  stdout: (line) => void process.stdout.write(`${line}\n`),
  stderr: (line) => void process.stderr.write(`${line}\n`),
});
