import fs from 'node:fs';
import { defineConfig } from 'vitest/config';

// Members with a config of their own name their project there; the others use project defaults.
// The public mirror omits members it doesn't ship.
const members = [
  'packages/contracts',
  'packages/utils',
  'packages/kit',
  'framework/engine',
  'framework/kernel',
  'framework/validators',
  'framework/controller',
  'framework/tests',
  'tools/ci-scripts',
  'packages/swaps',
  'packages/offers',
  'packages/fixed-income',
  'packages/oxlint-plugin',
  'packages/telemetry',
  'tools/realtime-app',
  'tools/journal',
  'tools/desk',
  'bots/blue-liquidation',
  'bots/vault-v1-reallocation',
  'bots/vault-v2-reallocation',
  'bots/midnight-liquidation',
  'bots/midnight-crossed-books',
  'bots/monitor',
  'bots/quoter',
  'bots/roller',
].filter((member) => fs.existsSync(new URL(`${member}/package.json`, import.meta.url)));

export default defineConfig({
  test: {
    projects: [
      // Workspace-wide invariants that belong to no single member (dependency deduplication).
      { test: { name: 'workspace', root: import.meta.dirname, include: ['test/**/*.test.ts'] } },
      ...members,
    ],
  },
});
