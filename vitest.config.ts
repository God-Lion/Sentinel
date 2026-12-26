import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const PLATFORM_ROOT = resolve(import.meta.dirname, '../SeraFort/serafort-platform-app');
const PLATFORM_PKGS = resolve(PLATFORM_ROOT, 'packages');

export default defineConfig({
  resolve: {
    alias: {
      '@serafort/ui-tokens/tokens': resolve(PLATFORM_PKGS, 'theme/dist/tokens.js'),
      '@serafort/ui-tokens': resolve(PLATFORM_PKGS, 'theme/dist/index.js'),
      '@serafort/ui-shell': resolve(PLATFORM_PKGS, 'layout/dist/shell.js'),
      '@serafort/theme': resolve(PLATFORM_PKGS, 'theme/dist/index.js'),
      '@serafort/platform-store': resolve(PLATFORM_PKGS, 'platform-store/src/index.ts'),
      '@serafort/shared-types': resolve(PLATFORM_PKGS, 'shared-types/dist/index.js'),
      immer: resolve(PLATFORM_ROOT, 'node_modules/immer'),
    },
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
        inline: ['zustand', /@serafort\//],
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
