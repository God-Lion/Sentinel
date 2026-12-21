#!/usr/bin/env node
/**
 * Minimal rapid verification gate (`pnpm run test:brief`) for light-kernel runs.
 *
 * Runs:
 *   1. `tsc --noEmit` (catches TypeScript & Node ESM `.js` specifier drift)
 *   2. Fast vitest unit/soak suites covering the light-kernel invariants
 */
import { spawnSync } from 'node:child_process';

const SUITES = [
  'test/edit_scope.test.ts',
  'test/pregate_guard.test.ts',
  'test/profile_policy.test.ts',
  'test/drain_streams.test.ts',
  'test/drain_soak.test.ts',
  'test/artifact_hygiene.test.ts',
];

const isWin = process.platform === 'win32';
const pnpmCmd = isWin ? 'pnpm.cmd' : 'pnpm';

function runStep(label, args) {
  const t0 = Date.now();
  const res = spawnSync(pnpmCmd, args, {
    stdio: 'inherit',
    shell: isWin,
  });
  const ms = Date.now() - t0;
  return { label, ok: res.status === 0, status: res.status ?? 1, ms };
}

const started = Date.now();
const steps = [];

const tsc = runStep('typecheck', ['run', 'typecheck']);
steps.push(tsc);

if (tsc.ok) {
  const vitest = runStep('vitest:brief', ['exec', 'vitest', 'run', ...SUITES]);
  steps.push(vitest);
}

const totalSec = ((Date.now() - started) / 1000).toFixed(2);
const allOk = steps.every((s) => s.ok);

console.log('\n--- test:brief summary ---');
for (const s of steps) {
  console.log(`  [${s.ok ? 'PASS' : 'FAIL'}] ${s.label} (${(s.ms / 1000).toFixed(2)}s)`);
}
console.log(`Result: ${allOk ? 'PASS' : 'FAIL'} (${totalSec}s)`);

process.exit(allOk ? 0 : 1);
