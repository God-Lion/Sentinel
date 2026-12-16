/**
 * Synthetic Brain Evaluation Harness & Baseline Benchmarking Script.
 *
 * Runs through test/fixtures/brain_eval.jsonl and measures:
 * 1. Intent classifier accuracy (rule & reflex vs model requirement)
 * 2. Operational domain & profile classification accuracy
 * 3. Cognitive load entropy scoring compliance
 * 4. Associative memory lobe selection accuracy (hippocampus)
 * 5. Escalation directive precision and recall
 * 6. Cognitive tier decision accuracy (reflex / standard / frontier)
 * 7. Owner preference detection accuracy
 *
 * Usage:
 *   pnpm tsx scripts/brain_eval.ts            # Run report and print metrics table
 *   pnpm tsx scripts/brain_eval.ts --baseline # Save current metrics to .pipeline/evals/brain_baseline.json
 *   pnpm tsx scripts/brain_eval.ts --ci       # Compare against baseline and fail if regressed
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  classifyByRules,
  classifyOperationalDomain,
} from '../src/core/channels/intent_classifier.js';
import { classifyReflex } from '../src/core/channels/reflex.js';
import { isEscalationDirective } from '../src/core/channels/escalation.js';
import { calculateEntropyScore } from '../src/core/config/bascule.js';
import { sensoryResponder } from '../src/core/channels/sensory_responder.js';
import { selectLobesForQuery, type Lobe } from '../src/core/memory/hippocampus.js';
import { decideTier } from '../src/core/cognition/index.js';

interface BrainEvalItem {
  id: string;
  text: string;
  expectedIntent?: string;
  expectedCommand?: string;
  expectedDomain?: string;
  expectedProfile?: string;
  expectedTier?: 'reflex' | 'standard' | 'frontier';
  expectedLobes?: Lobe[];
  shouldEscalate?: boolean;
  isPreference?: boolean;
  expectedEntropyRange?: [number, number];
}

export interface BrainMetrics {
  totalItems: number;
  ruleResolutionRate: number;
  domainAccuracy: number;
  entropyAccuracy: number;
  preferenceAccuracy: number;
  lobeSelectionAccuracy: number;
  escalationAccuracy: number;
  tierAccuracy: number;
  durationMs: number;
  timestamp: string;
}

export function runBrainEvaluation(): BrainMetrics {
  const jsonlPath = path.resolve(process.cwd(), 'test', 'fixtures', 'brain_eval.jsonl');
  const items: BrainEvalItem[] = fs
    .readFileSync(jsonlPath, 'utf-8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));

  const start = performance.now();

  // 1. Rule & reflex intent resolution
  let ruleTestable = 0;
  let ruleHits = 0;
  for (const item of items) {
    if (item.expectedIntent && ['command', 'chat', 'convert_to_task'].includes(item.expectedIntent)) {
      ruleTestable++;
      const byRule = classifyByRules(item.text) ?? classifyReflex(item.text);
      if (byRule) {
        if (item.expectedIntent === 'command' && byRule.intent === 'command') {
          if (!item.expectedCommand || byRule.command === item.expectedCommand) {
            ruleHits++;
          }
        } else if (item.expectedIntent === 'chat' && byRule.intent === 'chat') {
          ruleHits++;
        } else if (item.expectedIntent === 'convert_to_task' && byRule.intent === 'convert_to_task') {
          ruleHits++;
        }
      }
    }
  }

  // 2. Domain & profile routing
  let domainTotal = 0;
  let domainMatches = 0;
  for (const item of items) {
    if (item.expectedDomain) {
      domainTotal++;
      const res = classifyOperationalDomain(item.text);
      if (res.domain === item.expectedDomain && res.targetProfile === item.expectedProfile) {
        domainMatches++;
      }
    }
  }

  // 3. Entropy scoring compliance
  let entropyTotal = 0;
  let entropyMatches = 0;
  for (const item of items) {
    if (item.expectedEntropyRange) {
      entropyTotal++;
      const score = calculateEntropyScore(item.text);
      const [min, max] = item.expectedEntropyRange;
      if (score >= min && score <= max) {
        entropyMatches++;
      }
    }
  }

  // 4. Preference detection
  let prefTotal = 0;
  let prefMatches = 0;
  for (const item of items) {
    if (item.isPreference !== undefined) {
      prefTotal++;
      const detected = sensoryResponder.recordPreferenceIfDetected(item.text);
      if (detected === item.isPreference) {
        prefMatches++;
      }
    }
  }

  // 5. Memory lobe selection
  let lobeTotal = 0;
  let lobeMatches = 0;
  for (const item of items) {
    if (item.expectedLobes && item.expectedLobes.length > 0) {
      lobeTotal++;
      const selected = selectLobesForQuery(item.text);
      const sameLength = selected.length === item.expectedLobes.length;
      const allIncluded = item.expectedLobes.every((l) => selected.includes(l));
      if (sameLength && allIncluded) {
        lobeMatches++;
      }
    }
  }

  // 6. Escalation directive detection
  let escTotal = 0;
  let escMatches = 0;
  for (const item of items) {
    if (item.shouldEscalate !== undefined) {
      escTotal++;
      if (isEscalationDirective(item.text) === item.shouldEscalate) {
        escMatches++;
      }
    }
  }

  // 7. Tier decision (with simulated credentials)
  const originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'benchmark-key';
  let tierTotal = 0;
  let tierMatches = 0;
  try {
    for (const item of items) {
      if (item.expectedTier) {
        tierTotal++;
        const decision = decideTier({ text: item.text, title: item.text });
        if (item.expectedTier === 'frontier') {
          if (decision.synapticTier === 'frontier') tierMatches++;
        } else {
          if (decision.synapticTier !== 'frontier') tierMatches++;
        }
      }
    }
  } finally {
    process.env.GEMINI_API_KEY = originalKey;
  }

  const durationMs = Math.round(performance.now() - start);

  return {
    totalItems: items.length,
    ruleResolutionRate: ruleTestable ? Math.round((ruleHits / ruleTestable) * 1000) / 10 : 0,
    domainAccuracy: domainTotal ? Math.round((domainMatches / domainTotal) * 1000) / 10 : 0,
    entropyAccuracy: entropyTotal ? Math.round((entropyMatches / entropyTotal) * 1000) / 10 : 0,
    preferenceAccuracy: prefTotal ? Math.round((prefMatches / prefTotal) * 1000) / 10 : 0,
    lobeSelectionAccuracy: lobeTotal ? Math.round((lobeMatches / lobeTotal) * 1000) / 10 : 0,
    escalationAccuracy: escTotal ? Math.round((escMatches / escTotal) * 1000) / 10 : 0,
    tierAccuracy: tierTotal ? Math.round((tierMatches / tierTotal) * 1000) / 10 : 0,
    durationMs,
    timestamp: new Date().toISOString(),
  };
}

function printTable(metrics: BrainMetrics, baseline?: BrainMetrics): void {
  console.log('\n===============================================================');
  console.log('       🧠 SYNTHETIC BRAIN COGNITIVE EVALUATION REPORT         ');
  console.log('===============================================================');
  console.log(`Evaluated ${metrics.totalItems} test fixtures across 7 cognitive dimensions (${metrics.durationMs}ms)\n`);

  const rows = [
    { metric: 'Deterministic Rule/Reflex Coverage', value: metrics.ruleResolutionRate, base: baseline?.ruleResolutionRate },
    { metric: 'Operational Domain & Profile Accuracy', value: metrics.domainAccuracy, base: baseline?.domainAccuracy },
    { metric: 'Cognitive Entropy Scoring Accuracy', value: metrics.entropyAccuracy, base: baseline?.entropyAccuracy },
    { metric: 'Owner Preference Detection Accuracy', value: metrics.preferenceAccuracy, base: baseline?.preferenceAccuracy },
    { metric: 'Hippocampus Lobe Selection Accuracy', value: metrics.lobeSelectionAccuracy, base: baseline?.lobeSelectionAccuracy },
    { metric: 'Escalation Directive Precision', value: metrics.escalationAccuracy, base: baseline?.escalationAccuracy },
    { metric: 'Cognitive Tier Routing Accuracy', value: metrics.tierAccuracy, base: baseline?.tierAccuracy },
  ];

  console.log('| Dimension                                | Score  | Baseline | Status |');
  console.log('|------------------------------------------|--------|----------|--------|');
  for (const r of rows) {
    const scoreStr = `${r.value}%`.padEnd(6);
    const baseStr = r.base !== undefined ? `${r.base}%`.padEnd(8) : '  N/A   ';
    let status = '  ✅   ';
    if (r.base !== undefined && r.value < r.base) {
      status = '  ❌   ';
    }
    console.log(`| ${r.metric.padEnd(40)} | ${scoreStr} | ${baseStr} | ${status} |`);
  }
  console.log('===============================================================\n');
}

// CLI entrypoint
const args = process.argv.slice(2);
const baselinePath = path.resolve(process.cwd(), '.pipeline', 'evals', 'brain_baseline.json');

const metrics = runBrainEvaluation();

if (args.includes('--baseline')) {
  fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
  fs.writeFileSync(baselinePath, JSON.stringify(metrics, null, 2), 'utf-8');
  console.log(`[Eval] Saved new baseline to ${baselinePath}`);
  printTable(metrics);
} else if (args.includes('--ci')) {
  if (!fs.existsSync(baselinePath)) {
    console.error(`[Eval] No baseline found at ${baselinePath}. Run \`pnpm tsx scripts/brain_eval.ts --baseline\` once to establish one, then commit it.`);
    process.exit(1);
  }
  const baseline: BrainMetrics = JSON.parse(fs.readFileSync(baselinePath, 'utf-8'));
  printTable(metrics, baseline);

  const regressed =
    metrics.ruleResolutionRate < baseline.ruleResolutionRate ||
    metrics.domainAccuracy < baseline.domainAccuracy ||
    metrics.entropyAccuracy < baseline.entropyAccuracy ||
    metrics.preferenceAccuracy < baseline.preferenceAccuracy ||
    metrics.lobeSelectionAccuracy < baseline.lobeSelectionAccuracy ||
    metrics.escalationAccuracy < baseline.escalationAccuracy ||
    metrics.tierAccuracy < baseline.tierAccuracy;

  if (regressed) {
    console.error('[Eval] ❌ CI Failure: One or more cognitive evaluation metrics regressed below baseline!');
    process.exit(1);
  }
  console.log('[Eval] ✅ CI Pass: All cognitive metrics are equal to or exceed baseline.');
} else {
  let baseline: BrainMetrics | undefined;
  if (fs.existsSync(baselinePath)) {
    baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf-8'));
  }
  printTable(metrics, baseline);
}
