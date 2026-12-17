import { build as esbuild } from 'esbuild';
import { rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { BundleFailedError } from './errors';

// Bundles the bot entrypoint and the operator scripts to `dist/` with the lens registry that
// `scripts/build-lenses.ts` compiled, so production runs a plain `node` with no compiler.

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = join(ROOT, 'dist');
rmSync(DIST_DIR, { recursive: true, force: true });

try {
  await esbuild({
    entryPoints: [
      join(ROOT, 'src/index.ts'),
      join(ROOT, 'scripts/seed-liquidatable-positions.ts'),
      join(ROOT, 'scripts/seed-loan-collateral-position.ts'),
    ],
    outdir: DIST_DIR,
    outbase: ROOT,
    bundle: true,
    platform: 'node',
    format: 'esm',
    // CJS deps reaching for require() inside an ESM bundle need a real require.
    banner: {
      js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);",
    },
  });
} catch (error) {
  throw new BundleFailedError(error instanceof Error ? error.message : String(error));
}
