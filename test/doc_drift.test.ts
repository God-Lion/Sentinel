import { existsSync, readFileSync } from 'node:fs';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = path.resolve(process.cwd());
const DOCS_MD = path.resolve(REPO_ROOT, '..', 'docs.md');

const PHASE_MODULES = [
  'connectors/sdk/durability.ts',
  'src/core/a2a/department.ts',
  'src/core/events/event_store.ts',
  'src/core/events/pre_bus_filter.ts',
  'src/core/board/partition_store.ts',
  'src/core/context/thread_tracker.ts',
  'src/core/voice/adaptive_vad.ts',
  'src/core/improvement/worktree_gate.ts',
  'src/core/deploy/canary_verify.ts',
  'src/core/utils/storage_gate.ts',
  'scripts/verify_serafort_contracts.ts',
  'scripts/verify_canary_rollout.ts',
  'scripts/verify_all.mjs',
];

const STALE_TOKENS = ['src/godlion/', 'src/serafort/', 'dist/core/server.js', 'ISentinelConnector'];
const RECONCILIATION_LINE_RE = /\b(not|no|stale|instead|replaced|reconcil|legacy|earlier|never|removed|archived)\b/i;

describe('documentation & module drift guard', () => {
  it('contains all canonical Phase 1-5 modules and verification scripts', () => {
    const missing = PHASE_MODULES.filter((rel) => !existsSync(path.join(REPO_ROOT, rel)));
    expect(missing).toEqual([]);
  });

  it('keeps ../docs.md reconciled with implemented Phase 0-5 paths and contracts', () => {
    if (!existsSync(DOCS_MD)) return;
    const content = readFileSync(DOCS_MD, 'utf8');

    expect(content).toMatch(/Phases 0[–-]5\b.*complete/i);
    expect(content).not.toMatch(/src\/core\/events\/.*do \*\*not\*\* exist yet/i);
    expect(content).not.toMatch(/src\/core\/context\/.*do \*\*not\*\* exist yet/i);
    expect(content).not.toMatch(/Phases 2[–-]5 are planned work and are not yet implemented/i);

    const violations: string[] = [];
    for (const [idx, line] of content.split(/\r?\n/).entries()) {
      for (const token of STALE_TOKENS) {
        if (line.includes(token) && !RECONCILIATION_LINE_RE.test(line)) {
          violations.push(`line ${idx + 1}: "${token}" -> ${line.trim()}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
