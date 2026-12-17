import { build as esbuild } from 'esbuild';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// This script lives in `scripts/`, so paths resolve against the package root one level up.
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');

const DIST_DIR = join(ROOT, 'dist');
// Clean first so renamed/removed sources don't leave stale `dist/*.{js,d.ts}` behind (the `tsc`
// pass that follows reuses this dir).
rmSync(DIST_DIR, { recursive: true, force: true });

const SRC_DIR = join(ROOT, 'src');

await esbuild({
  entryPoints: [join(SRC_DIR, 'index.ts')],
  outdir: DIST_DIR,
  outbase: SRC_DIR,
  bundle: true,
  platform: 'node',
  format: 'esm',
});

// Emit ABI-array exports from the built bundle as JSON for consumers that need files.
// Skip contract objects; the artifacts are untracked build output.
const ABIS_DIR = join(ROOT, 'abis');
rmSync(ABIS_DIR, { recursive: true, force: true });
mkdirSync(ABIS_DIR, { recursive: true });

const bundled = (await import(join(DIST_DIR, 'index.js'))) as Record<string, unknown>;
let abiCount = 0;
for (const [name, value] of Object.entries(bundled)) {
  if (!name.endsWith('Abi') || !Array.isArray(value)) continue;
  const contract = name.slice(0, -'Abi'.length); // `MidnightAbi` -> `Midnight`
  writeFileSync(join(ABIS_DIR, `${contract}.json`), `${JSON.stringify(value, null, 2)}\n`);
  abiCount++;
}
console.log(`[build] wrote ${abiCount} ABI JSON file(s) to abis/`);
