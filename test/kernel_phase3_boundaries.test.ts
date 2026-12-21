import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';
// @ts-expect-error ESM script module without .d.ts
import { scanBoundaries } from '../scripts/boundary_check.mjs';

describe('Microkernel Phase 3: Architectural DAG Boundary Enforcement & Monorepo Readiness', () => {
  it('enforces zero architectural boundary violations across kernel, storage, workers, acp, zero-trust security, and UI', () => {
    const violations: Array<{ from: string; to: string; rule: string }> = scanBoundaries(process.cwd());
    const strictViolations = violations.filter(
      (v) =>
        v.from.startsWith('src/core/kernel/') ||
        v.from.startsWith('src/core/storage/') ||
        v.from.startsWith('src/core/workers/') ||
        v.from.startsWith('src/core/acp/') ||
        v.from.startsWith('src/core/security/') ||
        v.from.startsWith('src/ui/')
    );
    expect(strictViolations).toEqual([]);
  });

  it('configures pnpm-workspace.yaml with packages/* glob for physical monorepo extraction', () => {
    const raw = readFileSync(resolve(process.cwd(), 'pnpm-workspace.yaml'), 'utf8');
    expect(raw).toContain('packages:');
    expect(raw).toContain('packages/*');
  });
});
