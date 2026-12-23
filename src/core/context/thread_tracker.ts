/**
 * SQLite-Backed Conversation Thread Tracker with Rolling Compaction & Optional Event Sourcing.
 *
 * Maintains `conversation_turns` and `active_thread_states` per session:
 *   - CWE-532 scrubs every summary/topic/decision/question BEFORE persistence.
 *   - Write-first integration: when `eventBridge` is supplied, emits `session.turn_recorded`
 *     (and `session.summary_compacted`) so `seq` comes from the committed `EventStore`.
 *   - Marks external content explicitly as `[UNTRUSTED DATA]` inside `buildContextWindow`.
 */
import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import type { EventBusBridge } from '../events/event_bus_bridge.js';
import { redactCwe532Secrets } from '../telemetry/log_sanitizer.js';
import { DB_DIR, openDatabase } from '../utils/sqlite_file.js';
import type {
  ActiveThreadState,
  ConversationTurnRecord,
  SentinelExchangeRole,
} from './types.js';

interface TurnRow {
  turn_id: string;
  session_id: string;
  seq: number;
  role: SentinelExchangeRole;
  summary: string;
  raw_ref_id: string | null;
  topics_json: string;
  fingerprint: string;
  untrusted: number;
  created_at_ms: number;
}

interface ThreadStateRow {
  session_id: string;
  active_topics_json: string;
  decisions_json: string;
  open_questions_json: string;
  pending_approvals_json: string;
  rolling_summary: string;
  turn_count: number;
  last_seq: number;
  last_reported_status_hash: string | null;
  updated_at_ms: number;
}

const toTurn = (r: TurnRow): ConversationTurnRecord => ({
  turnId: r.turn_id,
  sessionId: r.session_id,
  seq: r.seq,
  role: r.role,
  summary: r.summary,
  rawRefId: r.raw_ref_id ?? undefined,
  topics: JSON.parse(r.topics_json) as string[],
  fingerprint: r.fingerprint,
  untrusted: r.untrusted === 1,
  createdAtMs: r.created_at_ms,
});

const toState = (r: ThreadStateRow): ActiveThreadState => ({
  sessionId: r.session_id,
  activeTopics: JSON.parse(r.active_topics_json) as string[],
  decisions: JSON.parse(r.decisions_json) as string[],
  openQuestions: JSON.parse(r.open_questions_json) as string[],
  pendingApprovals: JSON.parse(r.pending_approvals_json) as string[],
  rollingSummary: r.rolling_summary,
  turnCount: r.turn_count,
  lastSeq: r.last_seq,
  lastReportedStatusHash: r.last_reported_status_hash ?? undefined,
  updatedAtMs: r.updated_at_ms,
});

function createContextSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_turns (
      turn_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      role TEXT NOT NULL,
      summary TEXT NOT NULL,
      raw_ref_id TEXT,
      topics_json TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      untrusted INTEGER NOT NULL DEFAULT 0,
      created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conversation_turns_session ON conversation_turns (session_id, seq);

    CREATE TABLE IF NOT EXISTS active_thread_states (
      session_id TEXT PRIMARY KEY,
      active_topics_json TEXT NOT NULL,
      decisions_json TEXT NOT NULL,
      open_questions_json TEXT NOT NULL,
      pending_approvals_json TEXT NOT NULL,
      rolling_summary TEXT NOT NULL,
      turn_count INTEGER NOT NULL DEFAULT 0,
      last_seq INTEGER NOT NULL DEFAULT 0,
      last_reported_status_hash TEXT,
      updated_at_ms INTEGER NOT NULL
    );
  `);
}

function mergeUnique(existing: readonly string[], additions: readonly string[], max = 20): string[] {
  const out = [...existing];
  const seen = new Set(existing.map((x) => x.toLowerCase()));
  for (const item of additions) {
    const clean = item.trim();
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out.length > max ? out.slice(out.length - max) : out;
}

function scrubString(text: string): string {
  return String(redactCwe532Secrets(text)).trim();
}

function turnFingerprint(role: SentinelExchangeRole, summary: string): string {
  return createHash('sha256')
    .update(`${role}|${summary.toLowerCase().replace(/\s+/g, ' ').trim()}`, 'utf8')
    .digest('hex');
}

export interface ThreadTrackerOptions {
  maxTurnsBeforeCompact?: number;
  keepRecentTurns?: number;
  maxSummaryChars?: number;
  eventBridge?: EventBusBridge;
  now?: () => number;
}

export interface RecordTurnInput {
  sessionId: string;
  role: SentinelExchangeRole;
  summary: string;
  topics?: readonly string[];
  decisions?: readonly string[];
  openQuestions?: readonly string[];
  rawRefId?: string;
  untrusted?: boolean;
  turnId?: string;
}

export class ThreadTracker {
  private conn: Database.Database | null = null;
  private readonly maxTurnsBeforeCompact: number;
  private readonly keepRecentTurns: number;
  private readonly maxSummaryChars: number;
  private readonly eventBridge?: EventBusBridge;
  private readonly now: () => number;

  constructor(
    private readonly dbPath: string = ':memory:',
    options: ThreadTrackerOptions = {}
  ) {
    this.maxTurnsBeforeCompact = Math.max(4, options.maxTurnsBeforeCompact ?? 12);
    this.keepRecentTurns = Math.max(1, Math.min(options.keepRecentTurns ?? 4, this.maxTurnsBeforeCompact - 1));
    this.maxSummaryChars = Math.max(200, options.maxSummaryChars ?? 2000);
    this.eventBridge = options.eventBridge;
    this.now = options.now ?? Date.now;
  }

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      createContextSchema(this.conn);
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  async recordTurn(input: RecordTurnInput): Promise<ConversationTurnRecord> {
    const nowMs = this.now();
    const turnId = input.turnId ?? `turn_${randomUUID()}`;
    const summary = scrubString(input.summary);
    const topics = (input.topics ?? []).map(scrubString).filter(Boolean);
    const decisions = (input.decisions ?? []).map(scrubString).filter(Boolean);
    const openQuestions = (input.openQuestions ?? []).map(scrubString).filter(Boolean);
    const fingerprint = turnFingerprint(input.role, summary);
    const untrusted = input.untrusted === true;

    let seq = this.getState(input.sessionId).lastSeq + 1;
    if (this.eventBridge) {
      const published = await this.eventBridge.publish({
        idempotencyKey: `ctx:${input.sessionId}:${turnId}`,
        aggregateType: 'session',
        aggregateId: input.sessionId,
        eventType: 'session.turn_recorded',
        correlationId: input.sessionId,
        untrusted,
        payload: { turnId, role: input.role, summary, topics, fingerprint },
      });
      if (published.status === 'committed') {
        seq = published.record.seq;
      }
    }

    const compactedSummary = this.persistTurnAndCompact({
      turnId,
      sessionId: input.sessionId,
      seq,
      role: input.role,
      summary,
      rawRefId: input.rawRefId,
      topics,
      decisions,
      openQuestions,
      fingerprint,
      untrusted,
      createdAtMs: nowMs,
    });

    if (compactedSummary !== null && this.eventBridge) {
      await this.eventBridge.publish({
        idempotencyKey: `ctx:${input.sessionId}:compact:${seq}`,
        aggregateType: 'session',
        aggregateId: input.sessionId,
        eventType: 'session.summary_compacted',
        correlationId: input.sessionId,
        payload: { lastSeq: seq, summaryLength: compactedSummary.length },
      });
    }

    return {
      turnId,
      sessionId: input.sessionId,
      seq,
      role: input.role,
      summary,
      rawRefId: input.rawRefId,
      topics,
      fingerprint,
      untrusted,
      createdAtMs: nowMs,
    };
  }

  private persistTurnAndCompact(params: {
    turnId: string;
    sessionId: string;
    seq: number;
    role: SentinelExchangeRole;
    summary: string;
    rawRefId?: string;
    topics: readonly string[];
    decisions: readonly string[];
    openQuestions: readonly string[];
    fingerprint: string;
    untrusted: boolean;
    createdAtMs: number;
  }): string | null {
    const db = this.db;
    const tx = db.transaction(() => {
      db.prepare(
        `INSERT INTO conversation_turns (
           turn_id, session_id, seq, role, summary, raw_ref_id, topics_json, fingerprint, untrusted, created_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        params.turnId,
        params.sessionId,
        params.seq,
        params.role,
        params.summary,
        params.rawRefId ?? null,
        JSON.stringify(params.topics),
        params.fingerprint,
        params.untrusted ? 1 : 0,
        params.createdAtMs
      );

      const prev = this.getState(params.sessionId);
      const activeTopics = mergeUnique(prev.activeTopics, params.topics);
      const decisions = mergeUnique(prev.decisions, params.decisions);
      const openQuestions = mergeUnique(prev.openQuestions, params.openQuestions);

      let rollingSummary = prev.rollingSummary;
      let compacted: string | null = null;
      const storedTurns = db
        .prepare('SELECT * FROM conversation_turns WHERE session_id = ? ORDER BY seq ASC')
        .all(params.sessionId) as TurnRow[];

      if (storedTurns.length > this.maxTurnsBeforeCompact) {
        const toFoldCount = storedTurns.length - this.keepRecentTurns;
        const folded = storedTurns.slice(0, toFoldCount);
        const foldLines = folded.map(
          (t) => `[${t.role}${t.untrusted ? '/untrusted' : ''}] ${t.summary}`
        );
        const merged = [rollingSummary, ...foldLines].filter(Boolean).join('\n');
        rollingSummary =
          merged.length > this.maxSummaryChars
            ? merged.slice(merged.length - this.maxSummaryChars)
            : merged;
        const cutoffSeq = folded[folded.length - 1].seq;
        db.prepare('DELETE FROM conversation_turns WHERE session_id = ? AND seq <= ?').run(
          params.sessionId,
          cutoffSeq
        );
        compacted = rollingSummary;
      }

      const nextState: ActiveThreadState = {
        sessionId: params.sessionId,
        activeTopics,
        decisions,
        openQuestions,
        pendingApprovals: prev.pendingApprovals,
        rollingSummary,
        turnCount: prev.turnCount + 1,
        lastSeq: Math.max(prev.lastSeq, params.seq),
        lastReportedStatusHash: prev.lastReportedStatusHash,
        updatedAtMs: params.createdAtMs,
      };
      this.saveState(nextState);
      return compacted;
    });

    return tx.immediate();
  }

  getState(sessionId: string): ActiveThreadState {
    const row = this.db
      .prepare('SELECT * FROM active_thread_states WHERE session_id = ?')
      .get(sessionId) as ThreadStateRow | undefined;
    if (row) return toState(row);
    return {
      sessionId,
      activeTopics: [],
      decisions: [],
      openQuestions: [],
      pendingApprovals: [],
      rollingSummary: '',
      turnCount: 0,
      lastSeq: 0,
      updatedAtMs: 0,
    };
  }

  recentTurns(sessionId: string, limit = 20): ConversationTurnRecord[] {
    const bounded = Math.min(Math.max(Math.floor(limit), 1), 200);
    const rows = this.db
      .prepare('SELECT * FROM conversation_turns WHERE session_id = ? ORDER BY seq DESC LIMIT ?')
      .all(sessionId, bounded) as TurnRow[];
    return rows.reverse().map(toTurn);
  }

  addPendingApproval(sessionId: string, handle: string): ActiveThreadState {
    const prev = this.getState(sessionId);
    const next: ActiveThreadState = {
      ...prev,
      pendingApprovals: mergeUnique(prev.pendingApprovals, [scrubString(handle)]),
      updatedAtMs: this.now(),
    };
    this.saveState(next);
    return next;
  }

  resolvePendingApproval(sessionId: string, handle: string): ActiveThreadState {
    const prev = this.getState(sessionId);
    const target = handle.trim().toLowerCase();
    const next: ActiveThreadState = {
      ...prev,
      pendingApprovals: prev.pendingApprovals.filter((h) => h.toLowerCase() !== target),
      updatedAtMs: this.now(),
    };
    this.saveState(next);
    return next;
  }

  resolveOpenQuestion(sessionId: string, question: string): ActiveThreadState {
    const prev = this.getState(sessionId);
    const target = question.trim().toLowerCase();
    const next: ActiveThreadState = {
      ...prev,
      openQuestions: prev.openQuestions.filter((q) => q.toLowerCase() !== target),
      updatedAtMs: this.now(),
    };
    this.saveState(next);
    return next;
  }

  setLastReportedStatusHash(sessionId: string, hash: string, seq?: number): void {
    const prev = this.getState(sessionId);
    this.saveState({
      ...prev,
      lastReportedStatusHash: hash,
      lastSeq: seq !== undefined ? Math.max(prev.lastSeq, seq) : prev.lastSeq,
      updatedAtMs: this.now(),
    });
  }

  buildContextWindow(sessionId: string, maxChars = 2500): string {
    const state = this.getState(sessionId);
    const turns = this.recentTurns(sessionId, 12);
    const sections: string[] = [];

    if (state.rollingSummary) sections.push(`Rolling summary:\n${state.rollingSummary}`);
    if (state.activeTopics.length > 0) sections.push(`Active topics: ${state.activeTopics.join(', ')}`);
    if (state.decisions.length > 0) sections.push(`Decisions:\n- ${state.decisions.join('\n- ')}`);
    if (state.openQuestions.length > 0) sections.push(`Open questions:\n- ${state.openQuestions.join('\n- ')}`);
    if (state.pendingApprovals.length > 0) sections.push(`Pending approvals: ${state.pendingApprovals.join(', ')}`);
    if (turns.length > 0) {
      const lines = turns.map((t) =>
        t.untrusted
          ? `- [${t.role}] [UNTRUSTED DATA] ${t.summary}`
          : `- [${t.role}] ${t.summary}`
      );
      sections.push(`Recent turns:\n${lines.join('\n')}`);
    }

    const joined = sections.join('\n\n');
    return joined.length > maxChars ? joined.slice(joined.length - maxChars) : joined;
  }

  private saveState(state: ActiveThreadState): void {
    this.db
      .prepare(
        `INSERT INTO active_thread_states (
           session_id, active_topics_json, decisions_json, open_questions_json, pending_approvals_json,
           rolling_summary, turn_count, last_seq, last_reported_status_hash, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (session_id) DO UPDATE SET
           active_topics_json = excluded.active_topics_json,
           decisions_json = excluded.decisions_json,
           open_questions_json = excluded.open_questions_json,
           pending_approvals_json = excluded.pending_approvals_json,
           rolling_summary = excluded.rolling_summary,
           turn_count = excluded.turn_count,
           last_seq = excluded.last_seq,
           last_reported_status_hash = excluded.last_reported_status_hash,
           updated_at_ms = excluded.updated_at_ms`
      )
      .run(
        state.sessionId,
        JSON.stringify(state.activeTopics),
        JSON.stringify(state.decisions),
        JSON.stringify(state.openQuestions),
        JSON.stringify(state.pendingApprovals),
        state.rollingSummary,
        state.turnCount,
        state.lastSeq,
        state.lastReportedStatusHash ?? null,
        state.updatedAtMs
      );
  }
}

/** Opens the configured conversation context store (`PIPELINE_CONTEXT_DB`, default `db/context.db`). `off` disables it. */
export function contextStoreFromEnv(env: NodeJS.ProcessEnv = process.env): ThreadTracker | undefined {
  const setting = env.PIPELINE_CONTEXT_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return undefined;
  return new ThreadTracker(setting || `${DB_DIR}/context.db`);
}
