/**
 * Canonical registry of `PIPELINE_*_DB` SQLite stores and `.env.example` drift checker.
 *
 * Audits SQLite state sprawl across the codebase, defines cohesive ownership domains,
 * and ensures every runtime DB and security env reader is documented in `.env.example`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';

export type DbDomain = 'session_core' | 'board' | 'a2a' | 'memory' | 'ops';

export interface PipelineDbSpec {
  envVar: string;
  defaultFile: string;
  domain: DbDomain;
  includeInSessionBundle: boolean;
  description: string;
}

export const PIPELINE_DB_REGISTRY: readonly PipelineDbSpec[] = [
  { envVar: 'PIPELINE_CHAT_DB', defaultFile: 'db/chat.db', domain: 'session_core', includeInSessionBundle: true, description: 'Web & channel conversations and turns' },
  { envVar: 'PIPELINE_CONTEXT_DB', defaultFile: 'db/context.db', domain: 'session_core', includeInSessionBundle: true, description: 'Conversation thread state, rolling summaries, and status dedup anchors' },
  { envVar: 'PIPELINE_RUN_DB', defaultFile: 'db/run_state.db', domain: 'session_core', includeInSessionBundle: true, description: 'Suspended approval-gated initiative runs' },
  { envVar: 'PIPELINE_PREFS_DB', defaultFile: 'db/preferences.db', domain: 'session_core', includeInSessionBundle: true, description: 'UI & operator preferences' },
  { envVar: 'PIPELINE_BOARD_DB', defaultFile: 'db/board.db', domain: 'board', includeInSessionBundle: true, description: 'Task board, runs, goals, and path leases' },
  { envVar: 'PIPELINE_ALERTS_DB', defaultFile: 'db/alerts.db', domain: 'board', includeInSessionBundle: false, description: 'Autopilot and daemon alert history and deduplication state' },
  { envVar: 'PIPELINE_SCHEDULE_DB', defaultFile: 'db/schedules.db', domain: 'board', includeInSessionBundle: true, description: 'Recurring and scheduled tasks' },
  { envVar: 'PIPELINE_IDLE_DB', defaultFile: 'db/idle.db', domain: 'board', includeInSessionBundle: false, description: 'Quiet-hours job cooldowns and briefs' },
  { envVar: 'PIPELINE_IMPROVEMENT_DB', defaultFile: 'db/improvement.db', domain: 'ops', includeInSessionBundle: true, description: 'Self-improvement proposals and history' },
  { envVar: 'PIPELINE_LESSONS_DB', defaultFile: 'db/lessons.db', domain: 'memory', includeInSessionBundle: true, description: 'Procedural lessons from failed/retried runs' },
  { envVar: 'PIPELINE_MEMORY_DB', defaultFile: 'db/memory.db', domain: 'memory', includeInSessionBundle: true, description: 'Mnemory semantic/episodic store' },
  { envVar: 'PIPELINE_VECTOR_DB', defaultFile: 'db/vectors.db', domain: 'memory', includeInSessionBundle: false, description: 'Local vector embeddings store' },
  { envVar: 'PIPELINE_NOTES_DB', defaultFile: 'db/notes.db', domain: 'memory', includeInSessionBundle: false, description: 'Assistant notes store' },
  { envVar: 'PIPELINE_WORKSPACE_DB', defaultFile: 'db/workspaces', domain: 'ops', includeInSessionBundle: false, description: 'Per-workspace identity and ledger directory' },
  { envVar: 'PIPELINE_TRUST_DB', defaultFile: 'db/trust.db', domain: 'ops', includeInSessionBundle: false, description: 'Standing permission grants and trust audit trail' },
  { envVar: 'PIPELINE_AUDIT_DB', defaultFile: 'db/audit.db', domain: 'ops', includeInSessionBundle: false, description: 'Hash-chained command and workflow audit trail' },
  { envVar: 'PIPELINE_EVENTS_DB', defaultFile: 'db/events.db', domain: 'ops', includeInSessionBundle: true, description: 'Append-only event sourcing log, transactional outbox, snapshots, and deferred pre-bus backlog' },
  { envVar: 'PIPELINE_A2A_AUDIT_DB', defaultFile: 'db/a2a_audit.db', domain: 'a2a', includeInSessionBundle: false, description: 'A2A delegation audit log' },
  { envVar: 'PIPELINE_A2A_MEMORY_DB', defaultFile: 'db/a2a_memory.db', domain: 'a2a', includeInSessionBundle: false, description: 'A2A per-profile memory store' },
  { envVar: 'PIPELINE_A2A_TASKS_DB', defaultFile: 'db/a2a_tasks.db', domain: 'a2a', includeInSessionBundle: false, description: 'A2A delegated task ledger' },
] as const;

export const CORE_SECURITY_ENV_VARS = [
  'PIPELINE_API_AUTH',
  'PIPELINE_API_TOKEN',
  'PIPELINE_WEBHOOK_ALLOW_UNSIGNED',
  'PIPELINE_A2A_CONTEXT_SECRET',
  'PIPELINE_APPROVAL_SIGNING_SECRET',
] as const;

export interface EnvDriftReport {
  documentedCount: number;
  missingDbVars: string[];
  missingSecurityVars: string[];
  hasDrift: boolean;
}

/** Extracts all active or commented `KEY=` variable names from a `.env.example` file. */
export function parseEnvExampleKeys(content: string): Set<string> {
  const keys = new Set<string>();
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(/^\s*#?\s*([A-Z][A-Z0-9_]{2,})\s*=/);
    if (match) keys.add(match[1]);
  }
  return keys;
}

/** Checks that every registered `PIPELINE_*_DB` and core security env var is documented in `.env.example`. */
export function checkEnvExampleDrift(envExamplePath: string = path.resolve('.env.example')): EnvDriftReport {
  const content = readFileSync(envExamplePath, 'utf8');
  const keys = parseEnvExampleKeys(content);
  const missingDbVars = PIPELINE_DB_REGISTRY.map((d) => d.envVar).filter((k) => !keys.has(k));
  const missingSecurityVars = CORE_SECURITY_ENV_VARS.filter((k) => !keys.has(k));
  return {
    documentedCount: keys.size,
    missingDbVars,
    missingSecurityVars,
    hasDrift: missingDbVars.length > 0 || missingSecurityVars.length > 0,
  };
}

export interface RuntimeDbDriftReport {
  scannedFiles: number;
  discoveredDbVars: string[];
  unregisteredDbVars: string[];
  hasDrift: boolean;
}

const RUNTIME_DB_ENV_RE = /\b(?:env|process\.env)\.(PIPELINE_[A-Z0-9_]+_DB)\b/g;

function walkTsFiles(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue;
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) walkTsFiles(full, out);
    else if (entry.endsWith('.ts') && !entry.endsWith('.d.ts')) out.push(full);
  }
}

/**
 * Scans `srcRoot` for all runtime `env.PIPELINE_*_DB` readers and reports any DB env var
 * that is not registered in `PIPELINE_DB_REGISTRY`, preventing silent DB sprawl from
 * bypassing session exports, WAL checkpoints, or `.env.example` documentation.
 */
export function checkRuntimeDbRegistryDrift(srcRoot: string = path.resolve('src')): RuntimeDbDriftReport {
  const files: string[] = [];
  walkTsFiles(srcRoot, files);
  const discovered = new Set<string>();
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    let match: RegExpExecArray | null;
    RUNTIME_DB_ENV_RE.lastIndex = 0;
    while ((match = RUNTIME_DB_ENV_RE.exec(content)) !== null) {
      discovered.add(match[1]);
    }
  }
  const registered = new Set(PIPELINE_DB_REGISTRY.map((d) => d.envVar));
  const discoveredDbVars = [...discovered].sort();
  const unregisteredDbVars = discoveredDbVars.filter((v) => !registered.has(v));
  return {
    scannedFiles: files.length,
    discoveredDbVars,
    unregisteredDbVars,
    hasDrift: unregisteredDbVars.length > 0,
  };
}
