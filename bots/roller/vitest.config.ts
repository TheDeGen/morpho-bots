import { fileURLToPath } from 'node:url';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

const BOT_DIR = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  test: {
    name: 'roller',
    // vitest loads no .env file itself; the empty prefix also passes an exported RPC_URL_8453 through.
    env: loadEnv('test', BOT_DIR, ''),
  },
});
