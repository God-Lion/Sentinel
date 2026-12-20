/**
 * Loop-aware run triage & scorecard correlation:
 *   agentp runs diagnose [<runId>|--latest] [--log <path>] [--ollama-log <path>] [--json]
 *
 * Correlates pipeline logs, Ollama logs, and Scorecard/RunTrace metrics into
 * a single actionable diagnosis report highlighting repeat loops, LocalLLM 500s,
 * JSON repair failures, tool refusals, and empty-diff ASSIGNED runs.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { computeRunScorecard } from '../../core/telemetry/scorecard.js';
import type { RunTrace } from '../../core/telemetry/trace_store.js';
import { redactCwe532Secrets } from '../../core/telemetry/log_sanitizer.js';
import { CliError, EXIT_CODE, type CommandHandler } from '../contracts.js';

export type DiagnosisFindingCode =
  | 'HIGH_REPEAT_RATE'
  | 'LOOP_BREAKER'
  | 'REFUSAL_BREAKER'
  | 'LOCAL_LLM_500'
  | 'JSON_REPAIR_FAILURE'
  | 'EMPTY_DIFF'
  | 'TOOL_REFUSAL'
  | 'PREGATE_ROLLBACK';

export interface DiagnosisFinding {
  severity: 'critical' | 'warn' | 'info';
  code: DiagnosisFindingCode;
  summary: string;
  evidence: string[];
  remediation: string;
}

export interface RunDiagnosis {
  runId: string;
  status: string;
  gatePassed: boolean | null;
  metrics: {
    totalToolCalls: number;
    repeatedCalls: number;
    repeatRatePct: number;
    failedCalls: number;
    localLlm500Count: number;
    jsonRepairFailureCount: number;
    loopBreakerHits: number;
    refusalBreakerHits: number;
    toolRefusalCount: number;
    preGateRollbackCount: number;
    emptyDiffDetected: boolean;
  };
  findings: DiagnosisFinding[];
}

export interface DiagnoseInput {
  runId: string;
  pipelineLogText?: string;
  ollamaLogText?: string;
  trace?: RunTrace;
  status?: string;
  gatePassed?: boolean | null;
}

function matchingLines(text: string, re: RegExp, limit = 5): string[] {
  const out: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (re.test(line)) {
      out.push(redactCwe532Secrets(line.trim()).slice(0, 240));
      if (out.length >= limit) break;
    }
  }
  return out;
}

function countMatches(text: string, re: RegExp): number {
  const m = text.match(new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`));
  return m ? m.length : 0;
}

export function diagnoseRun(input: DiagnoseInput): RunDiagnosis {
  const pipelineText = input.pipelineLogText ?? '';
  const ollamaText = input.ollamaLogText ?? '';
  const combined = `${pipelineText}\n${ollamaText}`;

  let totalToolCalls = 0;
  let repeatedCalls = 0;
  let failedCalls = 0;

  if (input.trace) {
    const scorecard = computeRunScorecard([input.trace], [
      {
        status: input.status ?? 'UNKNOWN',
        gatePassed: input.gatePassed ?? undefined,
      },
    ]);
    totalToolCalls = scorecard.toolEfficiency.totalCalls;
    repeatedCalls = scorecard.toolEfficiency.repeatedCalls;
    failedCalls = scorecard.toolEfficiency.failedCalls;
  } else {
    // Parse scorecard summary lines from logs if no structured trace was supplied, e.g. "repeats=16/40" or "tool_failed=22/40"
    const repeatMatch = pipelineText.match(/repeats?=(\d+)\s*\/\s*(\d+)/i);
    if (repeatMatch) {
      repeatedCalls = Number(repeatMatch[1]);
      totalToolCalls = Math.max(totalToolCalls, Number(repeatMatch[2]));
    }
    const failMatch = pipelineText.match(/tool_failed=(\d+)\s*\/\s*(\d+)/i);
    if (failMatch) {
      failedCalls = Number(failMatch[1]);
      totalToolCalls = Math.max(totalToolCalls, Number(failMatch[2]));
    }
  }

  const repeatRatePct = totalToolCalls > 0 ? Number(((repeatedCalls / totalToolCalls) * 100).toFixed(1)) : 0;
  const loopBreakerHits = countMatches(pipelineText, /Loop breaker/i);
  const refusalBreakerHits = countMatches(pipelineText, /REFUSAL CIRCUIT BREAKER/i);
  const localLlm500Count = countMatches(combined, /LocalLLM.*500|HTTP\s+500.*ollama|status=500/i);
  const jsonRepairFailureCount = countMatches(
    combined,
    /write_workspace_file.*(?:JSON|repair|parse|500)|JSON repair.*fail/i
  );
  const toolRefusalCount = countMatches(
    pipelineText,
    /(?:run_bash|write_workspace_file).*(?:refused|denied|blocked|outside allowed|escape)/i
  );
  const preGateRollbackCount = pipelineText
    .split(/\r?\n/)
    .filter((line) => /PREGATE_ROLLBACK|Pre-gate rollback on|repro_bundles?[\\/]/i.test(line)).length;
  const emptyDiffDetected = /empty diff|0 files changed|no diff produced|ASSIGNED.*empty/i.test(pipelineText);

  let gatePassed: boolean | null = input.gatePassed ?? null;
  if (gatePassed === null) {
    if (/gate=FAIL/i.test(pipelineText)) gatePassed = false;
    else if (/gate=PASS/i.test(pipelineText)) gatePassed = true;
  }

  const status = input.status ?? (gatePassed === false ? 'GATE_FAILED' : gatePassed === true ? 'PASSED' : 'UNKNOWN');

  const findings: DiagnosisFinding[] = [];

  if (repeatRatePct >= 25 || repeatedCalls >= 10) {
    findings.push({
      severity: repeatRatePct >= 50 ? 'critical' : 'warn',
      code: 'HIGH_REPEAT_RATE',
      summary: `High tool repeat rate: ${repeatRatePct}% (${repeatedCalls}/${totalToolCalls} calls).`,
      evidence: matchingLines(pipelineText, /repeats?=|Loop breaker|repeated identical/i),
      remediation: 'Inspect repeated tool arguments, tighten tool error hints, or lower loop-breaker threshold.',
    });
  }

  if (loopBreakerHits > 0) {
    findings.push({
      severity: 'critical',
      code: 'LOOP_BREAKER',
      summary: `Loop breaker triggered ${loopBreakerHits} time(s).`,
      evidence: matchingLines(pipelineText, /Loop breaker/i),
      remediation: 'Check the preceding tool error or missing file/context causing the agent to retry identically.',
    });
  }

  if (refusalBreakerHits > 0) {
    findings.push({
      severity: 'critical',
      code: 'REFUSAL_BREAKER',
      summary: `Refusal circuit breaker triggered ${refusalBreakerHits} time(s).`,
      evidence: matchingLines(pipelineText, /REFUSAL CIRCUIT BREAKER/i),
      remediation: 'Verify allowed_roots / sandbox policy and ensure prompts do not request disallowed paths.',
    });
  }

  if (localLlm500Count > 0) {
    findings.push({
      severity: 'critical',
      code: 'LOCAL_LLM_500',
      summary: `Detected ${localLlm500Count} LocalLLM / Ollama HTTP 500 error(s).`,
      evidence: matchingLines(combined, /LocalLLM.*500|HTTP\s+500.*ollama|status=500/i),
      remediation: 'Check Ollama VRAM pressure, enforce SLM_PRIMARY_SLOTS=1, OLLAMA_KV_CACHE_TYPE=q8_0, and verify OLLAMA_CONTEXT_LENGTH via `agentp doctor --deep`.',
    });
  }

  if (jsonRepairFailureCount > 0) {
    findings.push({
      severity: 'warn',
      code: 'JSON_REPAIR_FAILURE',
      summary: `Detected ${jsonRepairFailureCount} tool JSON repair/parse failure(s) (e.g. write_workspace_file).`,
      evidence: matchingLines(combined, /write_workspace_file.*(?:JSON|repair|parse|500)|JSON repair.*fail/i),
      remediation: 'Lower PIPELINE_MAX_READ_CHARS (e.g. 24000) or switch `write_workspace_file` to smaller targeted patch edits instead of full-file JSON payloads.',
    });
  }

  if (toolRefusalCount > 0) {
    findings.push({
      severity: 'warn',
      code: 'TOOL_REFUSAL',
      summary: `Detected ${toolRefusalCount} tool security/path refusal(s).`,
      evidence: matchingLines(pipelineText, /(?:run_bash|write_workspace_file).*(?:refused|denied|blocked|outside allowed|escape)/i),
      remediation: 'Review profile allowedRoots and sandbox rules; ensure workspace paths stay inside repo root.',
    });
  }

  if (preGateRollbackCount > 0) {
    findings.push({
      severity: 'warn',
      code: 'PREGATE_ROLLBACK',
      summary: `Detected ${preGateRollbackCount} pre-gate snapshot rollback(s) with repro bundle reference(s).`,
      evidence: matchingLines(pipelineText, /PREGATE_ROLLBACK|Pre-gate rollback on|repro_bundles?[\\/]/i),
      remediation: 'Inspect the referenced redacted repro_bundle JSON to see the syntax/validator diagnostics that triggered rollback.',
    });
  }

  if (emptyDiffDetected) {
    findings.push({
      severity: 'warn',
      code: 'EMPTY_DIFF',
      summary: 'Run completed or stalled with an empty git diff.',
      evidence: matchingLines(pipelineText, /empty diff|0 files changed|no diff produced|ASSIGNED.*empty/i),
      remediation: 'Verify the agent wrote changes into the active worktree rather than exiting after read-only exploration.',
    });
  }

  return {
    runId: input.runId,
    status,
    gatePassed,
    metrics: {
      totalToolCalls,
      repeatedCalls,
      repeatRatePct,
      failedCalls,
      localLlm500Count,
      jsonRepairFailureCount,
      loopBreakerHits,
      refusalBreakerHits,
      toolRefusalCount,
      preGateRollbackCount,
      emptyDiffDetected,
    },
    findings,
  };
}

function readFlagValue(args: readonly string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) return args[i + 1];
    if (args[i]?.startsWith(`${name}=`)) return args[i]!.slice(name.length + 1);
  }
  return undefined;
}

export const cmdRunsDiagnose: CommandHandler<RunDiagnosis> = async (ctx) => {
  const explicitLog = readFlagValue(ctx.args, '--log');
  const explicitOllamaLog = readFlagValue(ctx.args, '--ollama-log');
  const positionalId = ctx.args.find((a) => !a.startsWith('-'));
  const runId = positionalId || 'latest';

  const candidatePipelineLogs = [
    explicitLog,
    '/content/pipeline.log',
    join(ctx.io.cwd, 'logs', 'agentp-server.log'),
    join(ctx.io.cwd, 'logs', 'colab-pipeline.log'),
  ].filter((p): p is string => Boolean(p));

  const pipelineLogPath = candidatePipelineLogs.find((p) => existsSync(p));
  if (explicitLog && !existsSync(explicitLog)) {
    throw new CliError(EXIT_CODE.USAGE_ERROR, 'LOG_NOT_FOUND', `Log file not found: ${explicitLog}`);
  }

  const candidateOllamaLogs = [
    explicitOllamaLog,
    '/content/ollama.log',
    join(ctx.io.cwd, 'logs', 'ollama.log'),
  ].filter((p): p is string => Boolean(p));
  const ollamaLogPath = candidateOllamaLogs.find((p) => existsSync(p));

  const pipelineLogText = pipelineLogPath ? readFileSync(pipelineLogPath, 'utf8') : '';
  const ollamaLogText = ollamaLogPath ? readFileSync(ollamaLogPath, 'utf8') : '';

  const diagnosis = diagnoseRun({ runId, pipelineLogText, ollamaLogText });
  const hasCritical = diagnosis.findings.some((f) => f.severity === 'critical');

  const lines = [
    `Run Diagnosis: ${diagnosis.runId} (status=${diagnosis.status}, gate=${diagnosis.gatePassed === null ? 'unknown' : diagnosis.gatePassed ? 'PASS' : 'FAIL'})`,
    `  Tool calls : total=${diagnosis.metrics.totalToolCalls}, repeats=${diagnosis.metrics.repeatedCalls} (${diagnosis.metrics.repeatRatePct}%), failed=${diagnosis.metrics.failedCalls}`,
    `  Errors     : LocalLLM500=${diagnosis.metrics.localLlm500Count}, jsonRepair=${diagnosis.metrics.jsonRepairFailureCount}, loopBreaker=${diagnosis.metrics.loopBreakerHits}, refusalBreaker=${diagnosis.metrics.refusalBreakerHits}`,
  ];
  if (diagnosis.findings.length === 0) {
    lines.push('  ✔ No failure signatures detected in available logs.');
  } else {
    lines.push('  Findings:');
    for (const f of diagnosis.findings) {
      const icon = f.severity === 'critical' ? '✖' : f.severity === 'warn' ? '⚠' : 'ℹ';
      lines.push(`    ${icon} [${f.code}] ${f.summary}`);
      lines.push(`      → ${f.remediation}`);
    }
  }

  return {
    data: diagnosis,
    mode: 'local',
    exitCode: hasCritical || diagnosis.gatePassed === false ? EXIT_CODE.GATE_OR_ROLLBACK : EXIT_CODE.OK,
    human: lines.join('\n'),
  };
};
