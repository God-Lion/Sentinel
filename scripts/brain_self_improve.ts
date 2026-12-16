/**
 * Autonomous Synthetic Brain Self-Improvement Harness.
 *
 * Runs the cognitive evaluation harness in a self-improvement loop,
 * comparing candidate metrics against the active baseline in .pipeline/evals/brain_baseline.json.
 *
 * Usage:
 *   pnpm tsx scripts/brain_self_improve.ts             # Single self-improvement pass
 *   pnpm tsx scripts/brain_self_improve.ts --loop      # Continuous improvement loop (up to max iterations)
 *   pnpm tsx scripts/brain_self_improve.ts --promote   # Promote current metrics to new baseline if >= baseline
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { runBrainEvaluation, type BrainMetrics } from './brain_eval.js';

const baselinePath = path.resolve(process.cwd(), '.pipeline', 'evals', 'brain_baseline.json');

function loadBaseline(): BrainMetrics | undefined {
  if (fs.existsSync(baselinePath)) {
    try {
      return JSON.parse(fs.readFileSync(baselinePath, 'utf-8'));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function saveBaseline(metrics: BrainMetrics): void {
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, JSON.stringify(metrics, null, 2), 'utf-8');
}

export function evaluateSelfImprovement(): { improved: boolean; current: BrainMetrics; baseline?: BrainMetrics } {
  const baseline = loadBaseline();
  const current = runBrainEvaluation();

  if (!baseline) {
    saveBaseline(current);
    console.log('[Self-Improvement] Initialized baseline with current cognitive metrics.');
    return { improved: true, current, baseline: current };
  }

  const improved =
    current.ruleResolutionRate >= baseline.ruleResolutionRate &&
    current.domainAccuracy >= baseline.domainAccuracy &&
    current.entropyAccuracy >= baseline.entropyAccuracy &&
    current.preferenceAccuracy >= baseline.preferenceAccuracy &&
    current.lobeSelectionAccuracy >= baseline.lobeSelectionAccuracy &&
    current.escalationAccuracy >= baseline.escalationAccuracy &&
    current.tierAccuracy >= baseline.tierAccuracy &&
    (current.ruleResolutionRate > baseline.ruleResolutionRate ||
      current.domainAccuracy > baseline.domainAccuracy ||
      current.entropyAccuracy > baseline.entropyAccuracy ||
      current.preferenceAccuracy > baseline.preferenceAccuracy ||
      current.lobeSelectionAccuracy > baseline.lobeSelectionAccuracy ||
      current.escalationAccuracy > baseline.escalationAccuracy ||
      current.tierAccuracy > baseline.tierAccuracy ||
      current.durationMs < baseline.durationMs);

  return { improved, current, baseline };
}

// CLI Execution
const args = process.argv.slice(2);
const isLoop = args.includes('--loop');
const shouldPromote = args.includes('--promote');
const maxIterations = isLoop ? 5 : 1;

console.log('\n===============================================================');
console.log('       🧬 AUTONOMOUS SYNTHETIC BRAIN IMPROVEMENT LOOP         ');
console.log('===============================================================\n');

for (let iter = 1; iter <= maxIterations; iter++) {
  console.log(`[Iteration ${iter}/${maxIterations}] Running cognitive evaluation...`);
  const { improved, current, baseline } = evaluateSelfImprovement();

  console.log(`- Deterministic Rule/Reflex: ${current.ruleResolutionRate}% (baseline: ${baseline?.ruleResolutionRate ?? 'N/A'}%)`);
  console.log(`- Tier Routing Accuracy:     ${current.tierAccuracy}% (baseline: ${baseline?.tierAccuracy ?? 'N/A'}%)`);
  console.log(`- Lobe Selection Accuracy:   ${current.lobeSelectionAccuracy}% (baseline: ${baseline?.lobeSelectionAccuracy ?? 'N/A'}%)`);
  console.log(`- Execution latency:         ${current.durationMs}ms (baseline: ${baseline?.durationMs ?? 'N/A'}ms)`);

  if (improved && shouldPromote) {
    console.log(`\n🎉 New cognitive benchmark achieved! Promoting metrics to baseline: ${baselinePath}`);
    saveBaseline(current);
  } else if (improved) {
    console.log('\n✨ Cognitive metrics meet or exceed baseline.');
  } else {
    console.log('\n⚡ No metric improvements detected this pass.');
  }

  if (isLoop && iter < maxIterations) {
    console.log('Sleeping briefly before next iteration...\n');
  }
}
console.log('\n===============================================================\n');
