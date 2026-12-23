#!/usr/bin/env node
/**
 * Single-command sequential release gate for Sentinel.
 *
 * Runs every static, contract, complexity, boundary, synthetic voice, canary storage,
 * and full Vitest check strictly in sequence so parallel jobs never contend on CPU/RAM.
 *
 * Usage:
 *   node scripts/verify_all.mjs
 */
import { spawnSync } from 'node:child_process';

const steps = [
  { name: 'typecheck', cmd: 'pnpm typecheck' },
  { name: 'typecheck:connectors', cmd: 'pnpm typecheck:connectors' },
  { name: 'verify:connectors', cmd: 'pnpm verify:connectors' },
  { name: 'complexity', cmd: 'pnpm complexity' },
  { name: 'boundaries', cmd: 'pnpm boundaries' },
  { name: 'voice:bench:synthetic', cmd: 'pnpm exec tsx scripts/bench_voice_e2e.ts --synthetic' },
  { name: 'verify:canary', cmd: 'pnpm verify:canary --db-dir db --skip-doctor' },
  { name: 'test', cmd: 'pnpm test' },
];

const startedAt = Date.now();
for (let i = 0; i < steps.length; i++) {
  const step = steps[i];
  console.log(`\n=== [${i + 1}/${steps.length}] ${step.name}: ${step.cmd} ===`);
  const t0 = Date.now();
  const res = spawnSync(step.cmd, { stdio: 'inherit', shell: true });
  const sec = ((Date.now() - t0) / 1000).toFixed(1);
  if (res.status !== 0) {
    console.error(`\n[verify:all] FAILED at "${step.name}" (exit=${res.status ?? 1}, ${sec}s)`);
    process.exit(res.status ?? 1);
  }
  console.log(`[verify:all] PASS "${step.name}" (${sec}s)`);
}

const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
console.log(`\n[verify:all] ALL ${steps.length} GATES PASSED in ${totalSec}s.`);
