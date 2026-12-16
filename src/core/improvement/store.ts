/**
 * What the pipeline knows about its own past runs, kept across restarts, so that something can later reason about how
 * the team is doing (which routes fire, how often the gate fails, what a run costs).
 *
 * `lessons.ts` keeps the *text* of what went wrong per workspace, but only for runs that failed or needed a retry, and
 * the run journal is in memory for half an hour. Neither can answer "how did the last 50 runs go?". This store holds one
 * small row per execution of an initiative instead. Writing a row must never be able to fail a run.
 */
import type Database from 'better-sqlite3';
import { openDatabase, DB_DIR } from '../utils/sqlite_file.js';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { SELF_MAINTENANCE_SQL } from './self_maintenance.js';

export interface RunStatInput {
  initiativeId: string;
  /** The profile (application) that ran it. */
  profile: string;
  /** The workspace the run was pointed at (an absolute path). */
  workspace: string;
  title?: string;
  /** The route the plan took (its archetype). */
  archetype: string;
  /** Agents the plan activated when the run started. */
  activeAgents: string[];
  /** Stages the plan ran once the run ended, when the application reports them (escalations add to the initial plan). */
  finalStages?: string[];
  /** How the run ended: the application's status, or `FAILED_EXECUTION` / `CANCELLED` when it threw. */
  status: string;
  /** Whether the quality gate passed; absent when the run had no gate (or ended before it). */
  gatePassed?: boolean;
  /** Attempts the quality gate needed. */
  attempts?: number;
  filesChanged?: number;
  durationMs: number;
  totalTokens?: number;
  /** Why a run that threw failed (sanitized, truncated). */
  error?: string;
  /** Where the tokens went: by provider, and the agents that spent the most; with what they cost. */
  usage?: RunUsageBreakdown;
}

export interface RunUsageBreakdown {
  pricedUsd?: number;
  unpricedTokens?: number;
  byProvider?: Record<string, { totalTokens: number; calls: number }>;
  topAgents?: Array<{ agent: string; totalTokens: number; calls: number }>;
}

export interface RunStat extends RunStatInput {
  id: number;
  createdAt: number;
}

/** Rows kept per profile; the oldest go first. */
export const MAX_RUN_STATS_PER_PROFILE = 2000;
const MAX_TEXT = 300;
const MAX_STAGES = 60;
const MAX_USAGE_JSON = 4000;

const clean = (text: string | undefined, max = MAX_TEXT): string | null => {
  if (text === undefined) return null;
  const value = String(sanitizeLogValue(text)).replace(/\s+/g, ' ').trim().slice(0, max);
  return value || null;
};

interface Row {
  id: number;
  created_at: number;
  profile: string;
  initiative_id: string;
  workspace: string;
  title: string | null;
  archetype: string;
  active_agents: string;
  final_stages: string | null;
  status: string;
  gate_passed: number | null;
  attempts: number | null;
  files_changed: number | null;
  duration_ms: number;
  total_tokens: number | null;
  error: string | null;
  usage_json: string | null;
}

const toStat = (row: Row): RunStat => ({
  id: row.id,
  createdAt: row.created_at,
  profile: row.profile,
  initiativeId: row.initiative_id,
  workspace: row.workspace,
  title: row.title ?? undefined,
  archetype: row.archetype,
  activeAgents: JSON.parse(row.active_agents) as string[],
  finalStages: row.final_stages === null ? undefined : (JSON.parse(row.final_stages) as string[]),
  status: row.status,
  gatePassed: row.gate_passed === null ? undefined : row.gate_passed === 1,
  attempts: row.attempts ?? undefined,
  filesChanged: row.files_changed ?? undefined,
  durationMs: row.duration_ms,
  totalTokens: row.total_tokens ?? undefined,
  error: row.error ?? undefined,
  usage: parseUsage(row.usage_json),
});

const parseUsage = (json: string | null): RunUsageBreakdown | undefined => {
  if (!json) return undefined;
  try {
    return JSON.parse(json) as RunUsageBreakdown;
  } catch {
    return undefined;
  }
};

export interface RunStatQuery {
  profile: string;
  /** Newest first. Default 50. */
  limit?: number;
  /** Only rows with an id below this one (paging backwards). */
  beforeId?: number;
}

/** How far a proposal is: only `pending` ones can be approved, only `applied` ones rolled back. */
export type ProposalStatus = 'pending' | 'applied' | 'rejected' | 'invalid' | 'stale' | 'rolled_back';

export interface ProposalInput {
  /** 1: an agent prompt, 2: a workflow, 3: an engine tool patch, 4: server route / engine upgrade. */
  level: 1 | 2 | 3 | 4;
  profile: string;
  /** The profile file the proposal replaces (`agents/<name>.md`), or for level 3 the patch's name. */
  target: string;
  /** Hash of the file as the proposal was written against; approving it later checks the file is still that one. */
  baseHash: string;
  /** Whether the profile itself owned the file then (false: inherited, so rolling back removes the override). */
  baseOwn: boolean;
  /** The whole new file (levels 1 and 2) or the patch text (level 3). */
  newContent: string;
  rationale: string;
  /** What the proposer was shown, so a reviewer can judge the claim. */
  evidence?: unknown;
  status: ProposalStatus;
  /** True when the change is big enough that it must be read in full rather than skimmed. */
  large: boolean;
  changedLines: number;
  /** What the validators said (errors for an `invalid` proposal, warnings otherwise). */
  findings: string[];
}

export interface Proposal extends ProposalInput {
  id: number;
  createdAt: number;
  decidedAt?: number;
  decidedBy?: string;
  note?: string;
  /** Hash of the file as this proposal left it, once applied. */
  appliedHash?: string;
  appliedAt?: number;
}

export type VersionSource = 'baseline' | 'proposal' | 'rollback';

export interface FileVersion {
  id: number;
  createdAt: number;
  profile: string;
  path: string;
  sha256: string;
  content: string;
  /** Whether the profile owned the file at that point. */
  own: boolean;
  source: VersionSource;
  proposalId?: number;
}

export interface ProposalQuery {
  profile?: string;
  status?: ProposalStatus;
  level?: 1 | 2 | 3 | 4;
  /** Newest first. Default 50. */
  limit?: number;
}

const MAX_PROPOSAL_CHARS = 200_000;
const MAX_NOTE = 1000;

interface ProposalRow {
  id: number;
  created_at: number;
  level: 1 | 2 | 3 | 4;
  profile: string;
  target: string;
  base_hash: string;
  base_own: number;
  new_content: string;
  rationale: string;
  evidence: string | null;
  status: ProposalStatus;
  large: number;
  changed_lines: number;
  findings: string;
  decided_at: number | null;
  decided_by: string | null;
  note: string | null;
  applied_hash: string | null;
  applied_at: number | null;
}

const toProposal = (row: ProposalRow): Proposal => ({
  id: row.id,
  createdAt: row.created_at,
  level: row.level,
  profile: row.profile,
  target: row.target,
  baseHash: row.base_hash,
  baseOwn: row.base_own === 1,
  newContent: row.new_content,
  rationale: row.rationale,
  evidence: row.evidence === null ? undefined : JSON.parse(row.evidence),
  status: row.status,
  large: row.large === 1,
  changedLines: row.changed_lines,
  findings: JSON.parse(row.findings) as string[],
  decidedAt: row.decided_at ?? undefined,
  decidedBy: row.decided_by ?? undefined,
  note: row.note ?? undefined,
  appliedHash: row.applied_hash ?? undefined,
  appliedAt: row.applied_at ?? undefined,
});

interface VersionRow {
  id: number;
  created_at: number;
  profile: string;
  path: string;
  sha256: string;
  content: string;
  own: number;
  source: VersionSource;
  proposal_id: number | null;
}

const toVersion = (row: VersionRow): FileVersion => ({
  id: row.id,
  createdAt: row.created_at,
  profile: row.profile,
  path: row.path,
  sha256: row.sha256,
  content: row.content,
  own: row.own === 1,
  source: row.source,
  proposalId: row.proposal_id ?? undefined,
});

/** What a decision on a proposal changes. */
export interface ProposalUpdate {
  status: ProposalStatus;
  decidedBy?: string;
  note?: string;
  appliedHash?: string;
}

export class ImprovementStore {
  private conn: Database.Database | null = null;

  /** The file is opened on first use, so importing this module creates nothing. `:memory:` keeps rows in the process. */
  constructor(private readonly dbPath: string = ':memory:') {}

  private get db(): Database.Database {
    if (!this.conn) {
      this.conn = openDatabase(this.dbPath);
      this.conn.exec(`
        CREATE TABLE IF NOT EXISTS run_stats (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at INTEGER NOT NULL,
          profile TEXT NOT NULL,
          initiative_id TEXT NOT NULL,
          workspace TEXT NOT NULL,
          title TEXT,
          archetype TEXT NOT NULL,
          active_agents TEXT NOT NULL,
          final_stages TEXT,
          status TEXT NOT NULL,
          gate_passed INTEGER,
          attempts INTEGER,
          files_changed INTEGER,
          duration_ms INTEGER NOT NULL,
          total_tokens INTEGER,
          error TEXT
        );
        CREATE INDEX IF NOT EXISTS run_stats_by_profile ON run_stats (profile, id);
        CREATE TABLE IF NOT EXISTS proposals (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at INTEGER NOT NULL,
          level INTEGER NOT NULL,
          profile TEXT NOT NULL,
          target TEXT NOT NULL,
          base_hash TEXT NOT NULL,
          base_own INTEGER NOT NULL,
          new_content TEXT NOT NULL,
          rationale TEXT NOT NULL,
          evidence TEXT,
          status TEXT NOT NULL,
          large INTEGER NOT NULL,
          changed_lines INTEGER NOT NULL,
          findings TEXT NOT NULL,
          decided_at INTEGER,
          decided_by TEXT,
          note TEXT,
          applied_hash TEXT,
          applied_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS proposals_by_profile ON proposals (profile, id);
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS versions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at INTEGER NOT NULL,
          profile TEXT NOT NULL,
          path TEXT NOT NULL,
          sha256 TEXT NOT NULL,
          content TEXT NOT NULL,
          own INTEGER NOT NULL,
          source TEXT NOT NULL,
          proposal_id INTEGER
        );
        CREATE INDEX IF NOT EXISTS versions_by_file ON versions (profile, path, id);
      `);
      // Files made before the token breakdown was kept
      const columns = this.conn.prepare('PRAGMA table_info(run_stats)').all() as Array<{ name: string }>;
      if (!columns.some((c) => c.name === 'usage_json')) this.conn.exec('ALTER TABLE run_stats ADD COLUMN usage_json TEXT');
    }
    return this.conn;
  }

  close(): void {
    this.conn?.close();
    this.conn = null;
  }

  /** Stores one row for an execution of an initiative. */
  recordRun(input: RunStatInput): RunStat {
    const createdAt = Date.now();
    const row = {
      profile: clean(input.profile, 100) ?? 'unknown',
      initiativeId: clean(input.initiativeId, 200) ?? 'unknown',
      workspace: clean(input.workspace, 500) ?? '',
      title: clean(input.title, 200),
      archetype: clean(input.archetype, 100) ?? 'unknown',
      activeAgents: input.activeAgents.slice(0, MAX_STAGES).map((a) => clean(a, 100) ?? ''),
      finalStages: input.finalStages?.slice(0, MAX_STAGES).map((s) => clean(s, 100) ?? ''),
      status: clean(input.status, 100) ?? 'unknown',
      error: clean(input.error),
    };
    const info = this.db
      .prepare(
        `INSERT INTO run_stats (created_at, profile, initiative_id, workspace, title, archetype, active_agents, final_stages,
           status, gate_passed, attempts, files_changed, duration_ms, total_tokens, error, usage_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        createdAt,
        row.profile,
        row.initiativeId,
        row.workspace,
        row.title,
        row.archetype,
        JSON.stringify(row.activeAgents),
        row.finalStages === undefined ? null : JSON.stringify(row.finalStages),
        row.status,
        input.gatePassed === undefined ? null : input.gatePassed ? 1 : 0,
        input.attempts ?? null,
        input.filesChanged ?? null,
        Math.max(0, Math.round(input.durationMs)),
        input.totalTokens ?? null,
        row.error,
        input.usage ? JSON.stringify(input.usage).slice(0, MAX_USAGE_JSON) : null
      );

    this.db
      .prepare('DELETE FROM run_stats WHERE profile = ? AND id NOT IN (SELECT id FROM run_stats WHERE profile = ? ORDER BY id DESC LIMIT ?)')
      .run(row.profile, row.profile, MAX_RUN_STATS_PER_PROFILE);

    return { ...input, ...row, title: row.title ?? undefined, error: row.error ?? undefined, id: Number(info.lastInsertRowid), createdAt };
  }

  /** The newest rows of a profile, newest first. */
  recentRuns(query: RunStatQuery): RunStat[] {
    const limit = Math.min(Math.max(query.limit ?? 50, 1), MAX_RUN_STATS_PER_PROFILE);
    const rows = this.db
      .prepare('SELECT * FROM run_stats WHERE profile = ? AND id < ? ORDER BY id DESC LIMIT ?')
      .all(query.profile, query.beforeId ?? Number.MAX_SAFE_INTEGER, limit) as Row[];
    return rows.map(toStat);
  }

  /**
   * The newest rows across all profiles, newest first. `excludeSelfMaintenance` leaves out the runs the system started on
   * itself (see `self_maintenance.ts`), filtered before the limit so they cannot crowd the real runs out of the window.
   */
  recentRunsAll(limit = 50, options: { excludeSelfMaintenance?: boolean } = {}): RunStat[] {
    const capped = Math.min(Math.max(limit, 1), MAX_RUN_STATS_PER_PROFILE);
    const where = options.excludeSelfMaintenance ? `WHERE NOT ${SELF_MAINTENANCE_SQL}` : '';
    const rows = this.db.prepare(`SELECT * FROM run_stats ${where} ORDER BY id DESC LIMIT ?`).all(capped) as Row[];
    return rows.map(toStat);
  }

  /** Removes the self-maintenance rows (see `self_maintenance.ts`); returns how many there were. */
  purgeSelfMaintenanceRuns(): number {
    return this.db.prepare(`DELETE FROM run_stats WHERE ${SELF_MAINTENANCE_SQL}`).run().changes;
  }

  countRuns(profile: string): number {
    return (this.db.prepare('SELECT COUNT(*) AS n FROM run_stats WHERE profile = ?').get(profile) as { n: number }).n;
  }

  /** The id of the newest run row (0 when there are none). */
  latestRunId(): number {
    return (this.db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM run_stats').get() as { n: number }).n;
  }

  /** A small remembered setting of the store itself (not about any one run). */
  getMeta(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
  }

  /** Forgets every row of every profile; returns how many there were. */
  clearRuns(): number {
    return this.db.prepare('DELETE FROM run_stats').run().changes;
  }

  // ---- proposals ----

  /** Stores a proposal. The text it carries is kept as given: it is a file, and a validator has already judged it. */
  addProposal(input: ProposalInput): Proposal {
    if (input.newContent.length > MAX_PROPOSAL_CHARS) throw new Error('The proposal is too large to store');
    const createdAt = Date.now();
    const evidence = input.evidence === undefined ? null : JSON.stringify(input.evidence);
    const findings = input.findings.slice(0, 40).map((f) => clean(f, 500) ?? '');
    const rationale = clean(input.rationale, 2000) ?? '';
    const info = this.db
      .prepare(
        `INSERT INTO proposals (created_at, level, profile, target, base_hash, base_own, new_content, rationale, evidence, status,
           large, changed_lines, findings)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        createdAt,
        input.level,
        input.profile,
        input.target,
        input.baseHash,
        input.baseOwn ? 1 : 0,
        input.newContent,
        rationale,
        evidence,
        input.status,
        input.large ? 1 : 0,
        input.changedLines,
        JSON.stringify(findings)
      );
    return { ...input, rationale, findings, id: Number(info.lastInsertRowid), createdAt };
  }

  getProposal(id: number): Proposal | undefined {
    const row = this.db.prepare('SELECT * FROM proposals WHERE id = ?').get(id) as ProposalRow | undefined;
    return row ? toProposal(row) : undefined;
  }

  /** Proposals, newest first. */
  listProposals(query: ProposalQuery = {}): Proposal[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (query.profile) {
      where.push('profile = ?');
      params.push(query.profile);
    }
    if (query.status) {
      where.push('status = ?');
      params.push(query.status);
    }
    if (query.level) {
      where.push('level = ?');
      params.push(query.level);
    }
    const limit = Math.min(Math.max(query.limit ?? 50, 1), 500);
    const rows = this.db
      .prepare(`SELECT * FROM proposals ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
      .all(...params, limit) as ProposalRow[];
    return rows.map(toProposal);
  }

  /** Records a decision. Only the fields given change; `decidedAt` is set to now. Returns the proposal, or undefined if there is none. */
  updateProposal(id: number, update: ProposalUpdate): Proposal | undefined {
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE proposals SET status = ?, decided_at = ?, decided_by = COALESCE(?, decided_by), note = COALESCE(?, note),
           applied_hash = COALESCE(?, applied_hash), applied_at = CASE WHEN ? = 'applied' THEN ? ELSE applied_at END
         WHERE id = ?`
      )
      .run(update.status, now, clean(update.decidedBy, 100), clean(update.note, MAX_NOTE), update.appliedHash ?? null, update.status, now, id);
    return this.getProposal(id);
  }

  // ---- file versions ----

  /** Keeps a copy of a profile file as it stood, so it can be put back. */
  addVersion(input: Omit<FileVersion, 'id' | 'createdAt'>): FileVersion {
    const createdAt = Date.now();
    const info = this.db
      .prepare('INSERT INTO versions (created_at, profile, path, sha256, content, own, source, proposal_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(createdAt, input.profile, input.path, input.sha256, input.content, input.own ? 1 : 0, input.source, input.proposalId ?? null);
    return { ...input, id: Number(info.lastInsertRowid), createdAt };
  }

  /** Every kept version of a file, newest first. */
  versionsOf(profile: string, path: string): FileVersion[] {
    const rows = this.db.prepare('SELECT * FROM versions WHERE profile = ? AND path = ? ORDER BY id DESC').all(profile, path) as VersionRow[];
    return rows.map(toVersion);
  }

  /** The version a proposal started from: the newest one that was kept before it was applied. */
  versionBefore(profile: string, path: string, versionId: number): FileVersion | undefined {
    const row = this.db
      .prepare('SELECT * FROM versions WHERE profile = ? AND path = ? AND id < ? ORDER BY id DESC LIMIT 1')
      .get(profile, path, versionId) as VersionRow | undefined;
    return row ? toVersion(row) : undefined;
  }

  /** The version a proposal's application stored. */
  versionOfProposal(proposalId: number): FileVersion | undefined {
    const row = this.db.prepare("SELECT * FROM versions WHERE proposal_id = ? AND source = 'proposal' ORDER BY id DESC LIMIT 1").get(proposalId) as VersionRow | undefined;
    return row ? toVersion(row) : undefined;
  }
}

/**
 * The store the server uses, from `PIPELINE_IMPROVEMENT_DB` (a file path; default `db/improvement.db`). `off`, `0`,
 * `false` or `no` keeps its rows in the process only.
 */
export function improvementStoreFromEnv(env: NodeJS.ProcessEnv = process.env): ImprovementStore {
  const setting = env.PIPELINE_IMPROVEMENT_DB?.trim();
  if (setting && /^(off|0|false|no)$/i.test(setting)) return new ImprovementStore(':memory:');
  return new ImprovementStore(setting || `${DB_DIR}/improvement.db`);
}

let active = new ImprovementStore(':memory:');

/** The store the pipeline records into. In the process until the server picks a file (`useImprovementStore`). */
export const getImprovementStore = (): ImprovementStore => active;

export function useImprovementStore(store: ImprovementStore): void {
  active = store;
}
