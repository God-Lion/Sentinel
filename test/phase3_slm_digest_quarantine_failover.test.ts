import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  getWorkspaceRoot,
  readWorkspaceFileTool,
  setWorkspaceRoot,
  writeWorkspaceFileTool,
} from '../src/core/runtime/tools.js';
import { resetRunGuards } from '../src/core/runtime/run_guards.js';
import { isFailoverError } from '../src/core/models/ring.js';

describe('Phase 3 — Cached read digests, malformed tool quarantine, and failover signals', () => {
  let prevRoot: string;
  let tempDir: string;

  beforeEach(() => {
    resetRunGuards();
    prevRoot = getWorkspaceRoot();
    tempDir = mkdtempSync(join(tmpdir(), 'phase3-runtime-'));
    setWorkspaceRoot(tempDir);
  });

  afterEach(() => {
    setWorkspaceRoot(prevRoot);
    resetRunGuards();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('returns full content on 1st read, compact CACHED_DIGEST on 2nd read, BLOCKED+digest on 3rd, and resets after edit', async () => {
    writeFileSync(join(tempDir, 'sample.ts'), 'export const value = 1;\n// line 2\n', 'utf8');

    // 1st read: full content
    const first = await readWorkspaceFileTool({ path: 'sample.ts' });
    expect(first.status).toBe('SUCCESS');
    expect(first.content).toContain('export const value = 1;');

    // 2nd identical read: compact CACHED_DIGEST instead of re-sending full content or hard-refusing
    const second = await readWorkspaceFileTool({ path: 'sample.ts' });
    expect(second.status).toBe('CACHED_DIGEST');
    expect(second.cached).toBe(true);
    expect(second.digest.contentHash).toBeTruthy();
    expect(second.pivot.suggestedTool).toBe('write_workspace_file');

    // 3rd identical read: circuit breaker BLOCKED with cachedDigest + pivot
    const third = await readWorkspaceFileTool({ path: 'sample.ts' });
    expect(third.status).toBe('BLOCKED');
    expect(third.cachedDigest?.contentHash).toBe(second.digest.contentHash);

    // After an intervening write, cache invalidates and fresh read succeeds
    const written = await writeWorkspaceFileTool({
      filePath: 'sample.ts',
      content: 'export const value = 2;\n',
    });
    expect(written.status).toBe('SUCCESS');

    const afterEdit = await readWorkspaceFileTool({ path: 'sample.ts' });
    expect(afterEdit.status).toBe('SUCCESS');
    expect(afterEdit.content).toContain('export const value = 2;');
  });

  it('quarantines repeated malformed tool-call payloads and exposes failoverRecommended recognized by failover ring', async () => {
    // 1st malformed write_workspace_file call -> ERROR, not yet quarantined
    const bad1 = await writeWorkspaceFileTool({ content: 'missing filePath' } as any);
    expect(bad1.status).toBe('ERROR');
    expect(bad1.errorCode).toBe('MODEL_FORMAT_ERROR');
    expect(bad1.quarantined).toBe(false);
    expect(bad1.failoverRecommended).toBe(false);

    // 2nd malformed call -> BLOCKED + quarantined + failoverRecommended
    const bad2 = await writeWorkspaceFileTool({ content: 'still missing filePath' } as any);
    expect(bad2.status).toBe('BLOCKED');
    expect(bad2.quarantined).toBe(true);
    expect(bad2.failoverRecommended).toBe(true);

    // Failover ring recognizes structured validation/stall errors
    expect(isFailoverError(new Error(bad2.error))).toBe(true);
    expect(isFailoverError(new Error('MODEL_FORMAT_ERROR: truncated JSON'))).toBe(true);
    expect(isFailoverError(new Error('STALL_BUDGET_EXCEEDED: 3 turns without diff'))).toBe(true);
  });
});
