import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    dedupe: [
      'react',
      'react-dom',
      'react-router-dom',
      '@mui/material',
      '@mui/icons-material',
      '@emotion/react',
      '@emotion/styled',
      'zustand',
    ],
  },
  test: {
    globals: true,
    environment: 'node',
    server: {
      deps: {
        inline: ['zustand'],
      },
    },
    // The suites see the built-in profiles only, never whatever a developer created under profiles/
    env: {
      PIPELINE_PROFILES_DIR: join(tmpdir(), 'agent-pipline-no-user-profiles'),
      // Merged copies of profiles that extend another land here, and are removed when the run ends (test/support/global_setup.ts)
      PIPELINE_TMP_DIR: join(tmpdir(), 'agent-pipline-test-tmp'),
      // Self-improvement is opt-in (PIPELINE_SELF_IMPROVEMENT in .env); the suites that need it ask for it themselves
      PIPELINE_SELF_IMPROVEMENT: '1',
      // The assistant's delegation stores (audit, tasks, memory) stay in the process, never in the developer's db/ folder
      PIPELINE_A2A_AUDIT_DB: 'on',
      PIPELINE_A2A_TASKS_DB: 'on',
      PIPELINE_A2A_MEMORY_DB: 'on',
      // Saved chats stay in the process too
      PIPELINE_CHAT_DB: 'on',
      // Standing permissions and their audit trail stay in the process too
      PIPELINE_TRUST_DB: 'off',
      // A run that changes files must not start `graphify update` in whatever workspace a suite points at
      PIPELINE_GRAPH_LIVE_REFRESH: '0',
      // Tests create and delete temporary workspace folders; the codebase watcher's background `git`
      // probes would hold a cwd handle there on Windows and make cleanup fail with EBUSY.
      PIPELINE_CODEBASE_WATCH: '0',
    },
    globalSetup: ['test/support/global_setup.ts'],
    // Runs in every worker before the test file's imports: blanks what the developer's .env would otherwise put in the environment
    setupFiles: ['test/support/env_isolation.ts'],
    testTimeout: 30000,
    include: ['test/**/*.test.ts', 'src/**/__tests__/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', '**/archive/**', '**/experimental/**'],
  },
});
