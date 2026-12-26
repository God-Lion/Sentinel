/** The tables of the board database, and what brings an older file up to date. Run once, when the file is first opened. */
import type Database from 'better-sqlite3';
import { LEASE_TABLE_SQL } from '../utils/lease.js';

export function createBoardSchema(conn: Database.Database): void {
  conn.exec(`
    CREATE TABLE IF NOT EXISTS board_meta (
      key TEXT PRIMARY KEY,
      value INTEGER NOT NULL
    );
    INSERT OR IGNORE INTO board_meta (key, value) VALUES ('revision', 0);
    CREATE TABLE IF NOT EXISTS board_tasks (
      id TEXT PRIMARY KEY,
      app TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL,
      status TEXT NOT NULL,
      assignee TEXT,
      priority INTEGER NOT NULL DEFAULT 1,
      high_impact INTEGER NOT NULL DEFAULT 0,
      autonomous INTEGER NOT NULL DEFAULT 0,
      target_directory TEXT NOT NULL,
      workspace_root TEXT,
      budget_usd REAL NOT NULL,
      verification_commands TEXT,
      require_changes INTEGER NOT NULL DEFAULT 0,
      read_only INTEGER NOT NULL DEFAULT 0,
      reference_artifact_ids TEXT,
      origin TEXT NOT NULL,
      created_by TEXT NOT NULL,
      parent_task_id TEXT,
      root_task_id TEXT NOT NULL,
      depth INTEGER NOT NULL DEFAULT 0,
      source_artifact_ids TEXT NOT NULL DEFAULT '[]',
      fingerprint TEXT,
      created_by_run_id INTEGER,
      note TEXT,
      result TEXT,
      artifact_ids TEXT NOT NULL DEFAULT '[]',
      tokens_spent INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      claimed_by TEXT,
      started_at INTEGER,
      finished_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      revision INTEGER NOT NULL,
      project_id TEXT,
      milestone_id TEXT,
      deadline_at INTEGER,
      estimated_minutes REAL,
      acceptance_criteria TEXT,
      risk_reduction REAL NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS board_tasks_by_status ON board_tasks (status, priority DESC, created_at);
    CREATE INDEX IF NOT EXISTS board_tasks_by_app_created ON board_tasks (app, created_at DESC);
    CREATE INDEX IF NOT EXISTS board_tasks_by_app_status ON board_tasks (app, status);
    CREATE INDEX IF NOT EXISTS board_tasks_by_fingerprint ON board_tasks (app, fingerprint);
    CREATE INDEX IF NOT EXISTS board_tasks_by_fp_only ON board_tasks (fingerprint);
    CREATE INDEX IF NOT EXISTS board_tasks_by_finished ON board_tasks (finished_at DESC);
    CREATE INDEX IF NOT EXISTS board_tasks_by_created_run ON board_tasks (created_by_run_id);
    CREATE INDEX IF NOT EXISTS board_tasks_by_root ON board_tasks (root_task_id);
    CREATE TABLE IF NOT EXISTS board_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      root_task_id TEXT NOT NULL,
      initiative_id TEXT,
      mode TEXT NOT NULL,
      trigger TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      status TEXT NOT NULL,
      tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS board_runs_by_task ON board_runs (task_id, id);
    CREATE INDEX IF NOT EXISTS board_runs_by_root ON board_runs (root_task_id);
    CREATE INDEX IF NOT EXISTS board_runs_by_start ON board_runs (started_at);
    -- Runs the board did not launch (a person at the UI, a schedule, the entity's own routines): they spend from the same daily budget
    CREATE TABLE IF NOT EXISTS board_external_spend (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      initiative_id TEXT NOT NULL,
      profile TEXT NOT NULL,
      source TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL,
      tokens INTEGER NOT NULL DEFAULT 0,
      cost_usd REAL NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS board_external_by_start ON board_external_spend (started_at);
    ${LEASE_TABLE_SQL}
    CREATE TABLE IF NOT EXISTS board_path_leases (
      task_id TEXT PRIMARY KEY,
      workspace_root TEXT NOT NULL,
      scope_path TEXT NOT NULL,
      owner TEXT NOT NULL,
      acquired_at INTEGER NOT NULL,
      heartbeat_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS board_path_leases_by_root ON board_path_leases (workspace_root, expires_at);
    CREATE TABLE IF NOT EXISTS board_io_waits (
      task_id TEXT PRIMARY KEY,
      partition_key TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      reason TEXT NOT NULL,
      callback_token TEXT,
      suspended_at INTEGER NOT NULL,
      heartbeat_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      resumed_at INTEGER,
      resume_payload TEXT
    );
    CREATE INDEX IF NOT EXISTS board_io_waits_by_expiry ON board_io_waits (resumed_at, expires_at);
    CREATE INDEX IF NOT EXISTS board_io_waits_by_partition ON board_io_waits (partition_key, resumed_at);
    CREATE TABLE IF NOT EXISTS board_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    -- Grooming suggestions a person turned down: the task and the text it had then, so an edited task may be suggested again
    CREATE TABLE IF NOT EXISTS board_triage_dismissed (
      task_id TEXT NOT NULL,
      basis TEXT NOT NULL,
      at INTEGER NOT NULL,
      PRIMARY KEY (task_id, basis)
    );
    CREATE TABLE IF NOT EXISTS board_goals (
      id TEXT PRIMARY KEY,
      app TEXT NOT NULL,
      title TEXT NOT NULL,
      objective TEXT NOT NULL,
      success_criteria TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      status_note TEXT,
      budget_usd REAL NOT NULL,
      auto_queue INTEGER NOT NULL DEFAULT 0,
      max_rounds INTEGER NOT NULL,
      rounds INTEGER NOT NULL DEFAULT 0,
      priority INTEGER NOT NULL DEFAULT 1,
      high_impact INTEGER NOT NULL DEFAULT 0,
      target_directory TEXT NOT NULL,
      workspace_root TEXT,
      progress TEXT,
      plan_failures INTEGER NOT NULL DEFAULT 0,
      next_plan_at INTEGER,
      last_planned_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    -- Master Execution Engine (P1): projects and milestones under the existing goals.
    CREATE TABLE IF NOT EXISTS board_projects (
      id TEXT PRIMARY KEY,
      app TEXT NOT NULL,
      goal_id TEXT,
      title TEXT NOT NULL,
      objective TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      priority INTEGER NOT NULL DEFAULT 1,
      due_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS board_projects_by_app_status ON board_projects (app, status);
    CREATE TABLE IF NOT EXISTS board_milestones (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      due_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS board_milestones_by_project_due ON board_milestones (project_id, due_at);
    -- Master Execution Engine (P2): task dependency DAG edges (task_id depends on depends_on_task_id).
    CREATE TABLE IF NOT EXISTS board_task_dependencies (
      task_id TEXT NOT NULL,
      depends_on_task_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'finish_to_start',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (task_id, depends_on_task_id)
    );
    CREATE INDEX IF NOT EXISTS board_task_dependencies_by_prereq ON board_task_dependencies (depends_on_task_id);
    -- Master Execution Engine (P3/P4): explainable scheduling decisions and saved plan state.
    CREATE TABLE IF NOT EXISTS board_scheduling_decisions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at INTEGER NOT NULL,
      task_id TEXT,
      kind TEXT NOT NULL,
      queue TEXT,
      score REAL,
      reason TEXT NOT NULL,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS board_scheduling_decisions_by_at ON board_scheduling_decisions (at DESC, id DESC);
    CREATE INDEX IF NOT EXISTS board_scheduling_decisions_by_task ON board_scheduling_decisions (task_id, at DESC);
    CREATE TABLE IF NOT EXISTS board_schedule_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  // A board made before goals existed has no goal column: add it, then index it (the index needs the column)
  const columns = conn.prepare('PRAGMA table_info(board_tasks)').all() as Array<{ name: string }>;
  if (!columns.some((c) => c.name === 'goal_id')) conn.exec('ALTER TABLE board_tasks ADD COLUMN goal_id TEXT');
  if (!columns.some((c) => c.name === 'env_probes')) conn.exec('ALTER TABLE board_tasks ADD COLUMN env_probes TEXT');
  if (!columns.some((c) => c.name === 'read_only')) conn.exec('ALTER TABLE board_tasks ADD COLUMN read_only INTEGER NOT NULL DEFAULT 0');
  // Master Execution Engine task columns (P1/P2/P3/P8): additive migrations for older board files.
  const taskMigrations: ReadonlyArray<[string, string]> = [
    ['project_id', 'TEXT'],
    ['milestone_id', 'TEXT'],
    ['deadline_at', 'INTEGER'],
    ['estimated_minutes', 'REAL'],
    ['acceptance_criteria', 'TEXT'],
    ['risk_reduction', 'REAL NOT NULL DEFAULT 0'],
  ];
  for (const [name, definition] of taskMigrations) {
    if (!columns.some((c) => c.name === name)) conn.exec(`ALTER TABLE board_tasks ADD COLUMN ${name} ${definition}`);
  }
  conn.exec('CREATE INDEX IF NOT EXISTS board_tasks_by_goal ON board_tasks (goal_id)');
  conn.exec('CREATE INDEX IF NOT EXISTS board_tasks_by_project ON board_tasks (project_id)');
  conn.exec('CREATE INDEX IF NOT EXISTS board_tasks_by_milestone ON board_tasks (milestone_id)');
  conn.exec('CREATE INDEX IF NOT EXISTS board_tasks_by_deadline ON board_tasks (deadline_at)');
  conn.exec('CREATE INDEX IF NOT EXISTS board_goals_by_app_status ON board_goals (app, status)');
}

