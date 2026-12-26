/**
 * Laya Phase 5 shadow-mode evaluation CLI.
 *
 * Replays recorded shadow comparisons from a JSONL fixture (default:
 * test/fixtures/laya_shadow_eval.jsonl) and reports honest metrics:
 * agreement / disagreement / abstention counts, latency quantiles, ECE against
 * explicit labels, and FP/FN rates against explicit labels.
 *
 * `--ci` NEVER passes on a small fixture: fewer than 1,000 shadow decisions are reported
 * as insufficient samples (exit code 2). Agreement is not proof of correctness.
 *
 * Usage:
 *   pnpm tsx scripts/laya_shadow_eval.ts [--fixture <path>] [--out <path>] [--ci]
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  evaluateShadowMetrics,
  shadowRecordFromFixture,
  type LayaShadowMetricsSnapshot,
  type LayaShadowRecord,
  type ShadowFixtureRecord,
} from '../src/core/laya/shadow.js';

interface CliOptions {
  fixturePath: string;
  outPath?: string;
  ci: boolean;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let fixturePath = resolve(process.cwd(), 'test', 'fixtures', 'laya_shadow_eval.jsonl');
  let outPath: string | undefined = resolve(process.cwd(), '.pipeline', 'laya', 'shadow_eval.json');
  let ci = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--fixture') {
      const value = argv[i + 1];
      if (!value) throw new Error('--fixture requires a path');
      fixturePath = resolve(process.cwd(), value);
      i += 1;
    } else if (arg === '--out') {
      const value = argv[i + 1];
      if (!value) throw new Error('--out requires a path');
      outPath = resolve(process.cwd(), value);
      i += 1;
    } else if (arg === '--no-write') {
      outPath = undefined;
    } else if (arg === '--ci') {
      ci = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: pnpm tsx scripts/laya_shadow_eval.ts [--fixture <path>] [--out <path>] [--no-write] [--ci]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { fixturePath, ...(outPath ? { outPath } : {}), ci };
}

export function loadShadowFixture(fixturePath: string): LayaShadowRecord[] {
  const lines = readFileSync(fixturePath, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const records: LayaShadowRecord[] = [];
  lines.forEach((line, index) => {
    const parsed = JSON.parse(line) as ShadowFixtureRecord;
    records.push(shadowRecordFromFixture(parsed, index));
  });
  return records;
}

function main(): number {
  const options = parseArgs(process.argv.slice(2));
  const records = loadShadowFixture(options.fixturePath);
  const metrics: LayaShadowMetricsSnapshot = evaluateShadowMetrics(records, { includeResource: true });
  if (options.outPath) {
    mkdirSync(dirname(options.outPath), { recursive: true });
    writeFileSync(options.outPath, `${JSON.stringify(metrics, null, 2)}\n`, 'utf8');
  }
  console.log(
    JSON.stringify(
      {
        fixture: options.fixturePath,
        ...(options.outPath ? { reportPath: options.outPath } : {}),
        counts: metrics.counts,
        agreementRate: metrics.agreementRate,
        abstentionRate: metrics.abstentionRate,
        errorRate: metrics.errorRate,
        latency: metrics.latency,
        overhead: metrics.overhead,
        ece: metrics.ece,
        errorRates: metrics.errorRates,
        insufficientSamplesForCi: metrics.insufficientSamplesForCi,
        minimumSamplesForCi: metrics.minimumSamplesForCi,
        correctnessDisclaimer: metrics.correctnessDisclaimer,
        ...(metrics.resourceSnapshot ? { resourceSnapshot: metrics.resourceSnapshot } : {}),
      },
      null,
      2
    )
  );
  if (options.ci && metrics.insufficientSamplesForCi) {
    console.error(
      `[laya-shadow-eval] CI NOT ELIGIBLE: insufficient shadow decisions (${metrics.counts.total} < ${metrics.minimumSamplesForCi}). ` +
        'Collect at least 1,000 representative shadow decisions from PIPELINE_LAYA_SHADOW=1 before gating.'
    );
    return 2;
  }
  if (options.ci) {
    console.error(
      `[laya-shadow-eval] Sample gate met (${metrics.counts.total} >= ${metrics.minimumSamplesForCi}); ` +
        'metrics are reported for human review. Agreement is not proof of correctness.'
    );
  }
  return 0;
}

try {
  process.exitCode = main();
} catch (err) {
  console.error(`[laya-shadow-eval] ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
}
