/**
 * Crash and failure log analysis for autonomous self-improvement.
 *
 * Reads recent logs from the `logs/` directory (written by DailyLogWriter),
 * extracts error messages, stack traces, failing components, and node/tool failures,
 * and infers the appropriate improvement target (prompt, routing, tool, server route, or engine upgrade).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { resolveLogDir } from '../server/log_writer.js';

export interface ParsedLogEntry {
  raw: string;
  timestamp?: string;
  level: 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' | 'UNKNOWN';
  runId?: string;
  component?: string;
  message: string;
}

export interface CrashLogDiagnostics {
  logFile?: string;
  totalLinesAnalyzed: number;
  errorEntries: ParsedLogEntry[];
  summary: string;
  errorMessages: string[];
  stackTrace: string[];
  failedComponent?: string;
  failedRunId?: string;
  failedNode?: string;
  failedTool?: string;
  inferredTarget?: string;
  rawSnippet: string;
}

const LOG_LINE_PATTERN = /^(\d{4}-\d{2}-\d{2}T[^\s]+)\s+([A-Z]+)\s*(?:\[run:([^\]]+)\])?\s*\[([^\]]+)\]\s*(.*)$/;
const DAILY_LOG_PATTERN = /^agent-pipeline-\d{4}-\d{2}-\d{2}\.log$/;
const IGNORED_LOG_COMPONENTS = new Set(['AutoHeal', 'CrashRecovery', 'Console']);
const INFRA_COMPONENTS = new Set([
  'Server',
  'Backend',
  'Board',
  'LLM',
  'SLM Dispatcher',
  'Voice',
  'WebAdapter',
  'ChannelGateway',
  'Scheduler',
  'Autopilot',
  'AutoHeal',
  'CrashRecovery',
  'Console',
]);

interface FailureAttribution {
  failedComponent?: string;
  failedRunId?: string;
  failedNode?: string;
  failedTool?: string;
  errorMessages: string[];
  stackTrace: string[];
}

function parseEntryLines(entry: ParsedLogEntry, out: { errorMessages: string[]; stackTrace: string[]; failedNode?: string; nodeFallback?: string; failedTool?: string }): void {
  const comp = entry.component;
  for (const line of entry.message.split('\n')) {
    if (/^\s*at\s+/.test(line)) {
      out.stackTrace.push(line.trim());
    } else if (/error|exception|fail/i.test(line)) {
      out.errorMessages.push(line.trim());
    }

    const nodeMatch = /node\s+([a-zA-Z0-9_-]+)\s+failed/i.exec(line);
    if (nodeMatch) {
      out.failedNode = nodeMatch[1];
    } else if (comp && /Node$/i.test(comp) && /^node failed:/i.test(line.trim())) {
      out.nodeFallback = comp;
    }

    const toolMatch = /tool\s+([a-zA-Z0-9_-]+)\s+FAILED/i.exec(line);
    if (toolMatch) out.failedTool = toolMatch[1];
  }
}

function collectFailureAttribution(errorEntries: ParsedLogEntry[], initialRunId?: string): FailureAttribution {
  const state: {
    errorMessages: string[];
    stackTrace: string[];
    failedNode?: string;
    nodeFallback?: string;
    failedTool?: string;
  } = { errorMessages: [], stackTrace: [] };
  let failedRunId = initialRunId;
  let errorComponent: string | undefined;
  let errorRunId: string | undefined;
  let warnComponent: string | undefined;
  let nodeFallbackRunId: string | undefined;

  for (const entry of errorEntries) {
    if (!failedRunId && entry.runId) failedRunId = entry.runId;
    const comp = entry.component;
    if (comp && !INFRA_COMPONENTS.has(comp)) {
      const sameRunHasAgent = Boolean(errorComponent && /Agent$/i.test(errorComponent) && errorRunId === entry.runId);
      if (entry.level === 'ERROR' && !(/Node$/i.test(comp) && sameRunHasAgent)) {
        errorComponent = comp;
        errorRunId = entry.runId;
      } else if (entry.level !== 'ERROR') {
        warnComponent = comp;
      }
    }
    const prevFallback = state.nodeFallback;
    parseEntryLines(entry, state);
    if (state.nodeFallback && state.nodeFallback !== prevFallback) {
      nodeFallbackRunId = entry.runId;
    }
  }

  const failedComponent = errorComponent ?? warnComponent;
  const keepNodeFallback = Boolean(state.nodeFallback && !(failedComponent && /Agent$/i.test(failedComponent) && nodeFallbackRunId === errorRunId));
  const failedNode = state.failedNode ?? (keepNodeFallback ? state.nodeFallback : undefined);

  return {
    failedComponent,
    failedRunId,
    failedNode,
    failedTool: state.failedTool,
    errorMessages: state.errorMessages,
    stackTrace: state.stackTrace,
  };
}

/**
 * Parses raw text lines from a daily log file into structured entries.
 */
export function parseLogEntries(rawText: string): ParsedLogEntry[] {
  const lines = rawText.split(/\r?\n/);
  const entries: ParsedLogEntry[] = [];
  let current: ParsedLogEntry | null = null;

  for (const line of lines) {
    if (!line.trim()) continue;
    const match = LOG_LINE_PATTERN.exec(line);
    if (match) {
      if (current) entries.push(current);
      const [, timestamp, levelStr, runId, component, message] = match;
      const level = (['ERROR', 'WARN', 'INFO', 'DEBUG'].includes(levelStr.trim())
        ? levelStr.trim()
        : 'UNKNOWN') as ParsedLogEntry['level'];
      current = {
        raw: line,
        timestamp,
        level,
        runId: runId?.trim(),
        component: component.trim(),
        message: message.trim(),
      };
    } else if (current) {
      // Continuation line (e.g. indented stack trace or multiline error)
      current.message += `\n${line.trim()}`;
      current.raw += `\n${line}`;
    } else {
      // Standalone line without header
      const isErr = /error|exception|fail|at\s+\S+\s+\(/i.test(line);
      entries.push({
        raw: line,
        level: isErr ? 'ERROR' : 'UNKNOWN',
        message: line.trim(),
      });
    }
  }

  if (current) entries.push(current);
  return entries;
}

/**
 * Finds all daily log files in the given directory sorted chronologically newest-first.
 */
export function findDailyLogFiles(dir: string = resolveLogDir()): string[] {
  if (!existsSync(dir)) return [];
  try {
    const files = readdirSync(dir)
      .filter((f) => DAILY_LOG_PATTERN.test(f))
      .sort((a, b) => b.localeCompare(a));
    return files.map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

export interface ExtractLogsOptions {
  dir?: string;
  runId?: string;
  initiativeId?: string;
  maxLines?: number;
  maxFiles?: number;
}

/**
 * Analyzes the `logs/` directory to extract recent crash or failure details.
 */
export function extractRecentCrashLogs(options: ExtractLogsOptions = {}): CrashLogDiagnostics {
  const dir = options.dir ?? resolveLogDir();
  const maxLines = options.maxLines ?? 200;
  const maxFiles = options.maxFiles ?? 2;
  const files = findDailyLogFiles(dir).slice(0, maxFiles);

  if (files.length === 0) {
    return {
      totalLinesAnalyzed: 0,
      errorEntries: [],
      summary: 'No log files found in ' + dir,
      errorMessages: [],
      stackTrace: [],
      rawSnippet: '',
    };
  }

  let allEntries: ParsedLogEntry[] = [];
  let primaryFile = files[0];

  for (const file of files) {
    try {
      const content = readFileSync(file, 'utf8');
      const entries = parseLogEntries(content);
      allEntries.push(...entries);
    } catch {
      // Best-effort file read
    }
  }

  // Filter entries if specific runId requested
  let relevant = allEntries;
  if (options.runId) {
    const matchingRun = allEntries.filter((e) => e.runId === options.runId);
    if (matchingRun.length > 0) relevant = matchingRun;
  }

  // Keep most recent entries up to maxLines
  const recentEntries = relevant.slice(-maxLines);

  // Extract errors and warnings (skipping AutoHeal/CrashRecovery/Console meta-lines)
  const errorEntries = recentEntries.filter(
    (e) =>
      !(e.component && IGNORED_LOG_COMPONENTS.has(e.component)) &&
      (e.level === 'ERROR' || /error|failed|exception|FAILED_EXECUTION/i.test(e.message) || /run failed/i.test(e.message))
  );

  const { failedComponent, failedRunId, failedNode, failedTool, errorMessages, stackTrace } = collectFailureAttribution(
    errorEntries,
    options.runId,
  );

  // Compile bounded summary (prevent recursive AutoHeal / 400 error-blob amplification)
  const rawSummary =
    errorMessages
      .slice(-3)
      .map((m) => (m.length > 200 ? `${m.slice(0, 197)}...` : m))
      .join('; ') ||
    (errorEntries.length > 0
      ? errorEntries[errorEntries.length - 1].message.slice(0, 300)
      : 'No explicit error messages identified in recent logs.');
  const summary = rawSummary.length > 600 ? `${rawSummary.slice(0, 597)}...` : rawSummary;

  const rawSnippet = errorEntries
    .slice(-15)
    .map((e) => e.raw)
    .join('\n');

  return {
    logFile: primaryFile,
    totalLinesAnalyzed: recentEntries.length,
    errorEntries,
    summary,
    errorMessages: [...new Set(errorMessages)],
    stackTrace: stackTrace.slice(0, 15),
    failedComponent,
    failedRunId,
    failedNode,
    failedTool,
    rawSnippet,
  };
}

function normalizeAgentName(raw: string): string {
  const stripped = raw.replace(/(Agent|Node)$/i, '');
  return stripped.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase().trim();
}

/**
 * Infers the best improvement target directory based on crash diagnostics and context.
 *
 * Targets:
 * - `<profile>/<agent>`: if an agent prompt crashed or failed quality check
 * - `<profile>/workflows/<workflow>`: if workflow routing or a stage node failed
 * - `<profile>/tools`: if a tool failed or capability was missing
 * - `server/routes/<name>`: if an HTTP server route failed
 * - `src/core/<file>`: if core engine threw an uncaught error or process crashed
 */
export function inferImprovementTarget(
  diagnostics: CrashLogDiagnostics,
  context: {
    profile?: string;
    workflow?: string;
    targetDirectory?: string;
    error?: unknown;
    source?: 'task_failure' | 'server_crash';
  } = {}
): string {
  const profile = (context.profile || 'assistant').toLowerCase().trim();

  // 1. Process / server crash -> core engine upgrade
  if (context.source === 'server_crash') {
    // Check stack trace for specific src/core file
    for (const frame of diagnostics.stackTrace) {
      const match = /(src\/core\/[a-zA-Z0-9_\/-]+\.ts)/.exec(frame);
      if (match) return match[1];
    }
    return 'src/core/server/index.ts';
  }

  // 2. Specific node or agent failure
  if (diagnostics.failedNode) {
    return `${profile}/${normalizeAgentName(diagnostics.failedNode)}`;
  }
  if (diagnostics.failedComponent && diagnostics.failedComponent !== 'Server' && diagnostics.failedComponent !== 'Backend') {
    return `${profile}/${normalizeAgentName(diagnostics.failedComponent)}`;
  }

  // 3. Missing tool / tool failure
  if (diagnostics.failedTool || /missing tool|tool execution error|unknown operation/i.test(diagnostics.summary)) {
    return `${profile}/tools`;
  }

  // 4. Server route error
  for (const msg of diagnostics.errorMessages) {
    const routeMatch = /\/api\/([a-zA-Z0-9_]+)/.exec(msg);
    if (routeMatch && routeMatch[1] !== 'initiatives' && routeMatch[1] !== 'board') {
      return `server/routes/${routeMatch[1]}`;
    }
  }

  // 5. Context provided target
  if (context.targetDirectory && context.targetDirectory.includes('/')) {
    return context.targetDirectory;
  }

  // 6. Check stack trace for core engine files (when not attributable to an agent)
  for (const frame of diagnostics.stackTrace) {
    const coreMatch = /(src\/core\/[a-zA-Z0-9_\/-]+\.ts)/.exec(frame);
    if (coreMatch) {
      return coreMatch[1];
    }
  }

  // 7. Workflow routing fallback
  const wf = context.workflow || 'devlopement';
  return `${profile}/workflows/${wf}`;
}

/**
 * Formats crash diagnostics into human- and model-readable evidence markdown.
 */
export function renderCrashLogEvidence(diagnostics: CrashLogDiagnostics): string {
  const parts: string[] = ['### Crash & Error Log Analysis from logs/'];

  if (diagnostics.logFile) {
    parts.push(`- Log file analyzed: \`${diagnostics.logFile}\``);
  }
  if (diagnostics.failedRunId) {
    parts.push(`- Failed run ID: \`${diagnostics.failedRunId}\``);
  }
  if (diagnostics.failedComponent) {
    parts.push(`- Failed component: \`${diagnostics.failedComponent}\``);
  }
  if (diagnostics.failedNode) {
    parts.push(`- Failed pipeline node: \`${diagnostics.failedNode}\``);
  }
  if (diagnostics.failedTool) {
    parts.push(`- Failed tool/operation: \`${diagnostics.failedTool}\``);
  }

  if (diagnostics.errorMessages.length > 0) {
    parts.push('#### Recent Error Messages:');
    for (const msg of diagnostics.errorMessages.slice(0, 5)) {
      parts.push(`> ${msg}`);
    }
  }

  if (diagnostics.stackTrace.length > 0) {
    parts.push('#### Stack Trace:');
    parts.push('```');
    parts.push(diagnostics.stackTrace.slice(0, 10).join('\n'));
    parts.push('```');
  }

  if (diagnostics.rawSnippet) {
    parts.push('#### Raw Log Snippet:');
    parts.push('```');
    parts.push(diagnostics.rawSnippet.slice(0, 2000));
    parts.push('```');
  }

  return parts.join('\n');
}
