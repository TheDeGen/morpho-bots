import { fileURLToPath } from 'node:url';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

const BOT_DIR = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  test: {
    name: 'midnight-liquidation',
    // vitest does not load .env files itself. The fork suite reads RPC_URL_8453 from
    // .env.test.local and skips when it is unset. `loadEnv` with an empty prefix passes an
    // already-exported value straight through, so CI's secret survives.
    env: loadEnv('test', BOT_DIR, ''),
  },
});
