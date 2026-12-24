import { defineConfig } from 'vitest/config';

// Members with a config of their own name their project there; the others use project defaults.
const members = [
  'packages/utils',
  'packages/kit',
  'framework/engine',
  'framework/kernel',
  'framework/validators',
  'framework/controller',
  'packages/offers',
  'packages/fixed-income',
  'packages/oxlint-plugin',
  'packages/telemetry',
  'tools/desk',
  'bots/quoter',
];

export default defineConfig({
  test: {
    projects: [
      // Workspace-wide invariants that belong to no single member (dependency deduplication).
      { test: { name: 'workspace', root: import.meta.dirname, include: ['test/**/*.test.ts'] } },
      ...members,
    ],
  },
});
