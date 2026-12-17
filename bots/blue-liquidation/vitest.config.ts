import { fileURLToPath } from 'node:url';
import { loadEnv } from 'vite';
import { defineConfig } from 'vitest/config';

const BOT_DIR = fileURLToPath(new URL('.', import.meta.url));

export default defineConfig({
  test: {
    name: 'blue-liquidation',
    // Load the fork RPC from `.env.test.local` without overriding the exported CI value.
    // Missing credentials stay unset so the fork suite can intentionally skip locally.
    env: loadEnv('test', BOT_DIR, ''),
  },
});
