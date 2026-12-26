/**
 * Laya Phase 1 baseline report CLI.
 *
 * Reads existing Sentinel telemetry only (run traces + read-only resource snapshot), never
 * runs Laya inference, and writes:
 *   .pipeline/laya/baseline.json
 *   .pipeline/laya/baseline.md
 *
 * Usage:
 *   pnpm tsx scripts/laya_baseline.ts [--out <dir>] [--traces <n>]
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { runTraceCollector } from '../src/core/telemetry/trace_store.js';
import { getResourceSnapshot } from '../src/core/telemetry/resource_snapshot.js';
import {
  buildLayaBaselineReport,
  renderLayaBaselineMarkdown,
  summarizeLayaBaseline,
} from '../src/core/laya/baseline.js';

interface CliOptions {
  outDir: string;
  traceLimit: number;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let outDir = resolve(process.cwd(), '.pipeline', 'laya');
  let traceLimit = 100;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--out') {
      const value = argv[i + 1];
      if (!value) throw new Error('--out requires a directory path');
      outDir = resolve(process.cwd(), value);
      i += 1;
    } else if (arg === '--traces') {
      const value = Number(argv[i + 1]);
      if (!Number.isFinite(value) || value <= 0) throw new Error('--traces requires a positive number');
      traceLimit = Math.floor(value);
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: pnpm tsx scripts/laya_baseline.ts [--out <dir>] [--traces <n>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { outDir, traceLimit };
}

function main(): void {
  const options = parseArgs(process.argv.slice(2));
  const traces = runTraceCollector.listTraces(options.traceLimit);
  let resource;
  try {
    resource = getResourceSnapshot();
  } catch {
    resource = undefined;
  }
  const report = buildLayaBaselineReport({ traces, ...(resource ? { resource } : {}) });
  mkdirSync(options.outDir, { recursive: true });
  const jsonPath = join(options.outDir, 'baseline.json');
  const mdPath = join(options.outDir, 'baseline.md');
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  writeFileSync(mdPath, renderLayaBaselineMarkdown(report), 'utf8');
  console.log(JSON.stringify({ ...summarizeLayaBaseline(report), jsonPath, mdPath }, null, 2));
}

try {
  main();
} catch (err) {
  console.error(`[laya-baseline] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
