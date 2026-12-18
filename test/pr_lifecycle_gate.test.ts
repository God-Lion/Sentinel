import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { validatePrPreconditions } from '../src/core/execution/pr_lifecycle.js';

describe('validatePrPreconditions', () => {
  it('blocks non-scoped branches, dirty git status, and failing typecheck', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'pr-gate-'));
    try {
      await fs.writeFile(path.join(tmp, 'package.json'), JSON.stringify({ scripts: { typecheck: 'tsc --noEmit' } }));
      await fs.mkdir(path.join(tmp, 'node_modules'), { recursive: true });

      // 1. Non-scoped branch rejected
      const badBranch = await validatePrPreconditions({ branch: 'main', runRoot: tmp });
      expect(badBranch.ok).toBe(false);

      // 2. Dirty git status rejected
      const dirty = await validatePrPreconditions({
        branch: 'agent/task-abc123',
        runRoot: tmp,
        runCmd: vi.fn().mockResolvedValueOnce({ stdout: ' M src/a.ts\n', stderr: '' }),
      });
      expect(dirty.ok).toBe(false);

      // 3. Failing typecheck rejected
      const badTsc = await validatePrPreconditions({
        branch: 'agent/task-abc123',
        runRoot: tmp,
        runCmd: vi
          .fn()
          .mockResolvedValueOnce({ stdout: '', stderr: '' })
          .mockRejectedValueOnce(new Error('TS2305: Module has no exported member')),
      });
      expect(badTsc.ok).toBe(false);

      // 4. Clean scoped branch + passing typecheck -> ok
      const good = await validatePrPreconditions({
        branch: 'agent/task-abc123',
        runRoot: tmp,
        runCmd: vi
          .fn()
          .mockResolvedValueOnce({ stdout: '', stderr: '' })
          .mockResolvedValueOnce({ stdout: '', stderr: '' }),
      });
      expect(good).toEqual({ ok: true });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
