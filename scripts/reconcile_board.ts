#!/usr/bin/env tsx
/**
 * Inspects and optionally archives stale or accidental `todo` tasks on `db/board.db`
 * (e.g., explain-only chat follow-ups like `TASK-MXSDV934D5F8`) before a Colab run.
 *
 * Defaults to dry-run (read-only inspection). Never deletes rows; `--apply` transitions
 * matched tasks to `archived` (restorable) with an audit note.
 *
 * Usage:
 *   pnpm board:reconcile
 *   pnpm board:reconcile -- --archive TASK-MXSDV934D5F8 --apply
 *   pnpm board:reconcile -- --archive-explain-noise --apply
 *   pnpm board:reconcile -- --archive-stale-todo --older-than-hours 12 --apply
 */
import * as path from 'node:path';
import { BoardStore } from '../src/core/board/store.js';
import type { BoardTask } from '../src/core/board/types.js';
import { isExplainOnlyTurn } from '../src/core/channels/patterns.js';
import { DB_DIR } from '../src/core/utils/sqlite_file.js';

interface CliOpts {
  dbPath: string;
  apply: boolean;
  archiveIds: Set<string>;
  archiveExplainNoise: boolean;
  archiveStaleTodo: boolean;
  archiveIdeationNoise: boolean;
  olderThanHours: number;
  help: boolean;
}

function parseArgs(argv: readonly string[]): CliOpts {
  const opts: CliOpts = {
    dbPath: path.join(DB_DIR, 'board.db'),
    apply: false,
    archiveIds: new Set<string>(),
    archiveExplainNoise: false,
    archiveStaleTodo: false,
    archiveIdeationNoise: false,
    olderThanHours: 24,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') continue;
    if (arg === '-h' || arg === '--help') opts.help = true;
    else if (arg === '--apply') opts.apply = true;
    else if (arg === '--db' && argv[i + 1]) opts.dbPath = argv[++i];
    else if (arg === '--archive' && argv[i + 1]) {
      for (const id of argv[++i].split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)) {
        opts.archiveIds.add(id);
      }
    } else if (arg === '--archive-explain-noise') opts.archiveExplainNoise = true;
    else if (arg === '--archive-stale-todo') opts.archiveStaleTodo = true;
    else if (arg === '--archive-ideation-noise') opts.archiveIdeationNoise = true;
    else if (arg === '--older-than-hours' && argv[i + 1]) {
      const n = Number(argv[++i]);
      if (Number.isFinite(n) && n >= 0) opts.olderThanHours = n;
    }
  }
  return opts;
}

function reasonToArchive(task: BoardTask, opts: CliOpts, nowMs: number, newestIdeationId?: string): string | undefined {
  if (opts.archiveIds.has(task.id.toUpperCase())) return 'explicit --archive ID match';
  if (
    opts.archiveIdeationNoise &&
    (task.status === 'backlog' || task.status === 'todo') &&
    (task.createdBy === 'agent:ideation' || /^Ideation proposals\b/i.test(task.title)) &&
    task.id !== newestIdeationId
  ) {
    return 'older/duplicate ideation proposal stub';
  }
  if (task.status !== 'todo') return undefined;
  if (opts.archiveExplainNoise && (isExplainOnlyTurn(task.title) || isExplainOnlyTurn(task.description ?? ''))) {
    return 'explain-only chat follow-up accidentally queued as task';
  }
  if (opts.archiveStaleTodo) {
    const ageHours = (nowMs - Date.parse(task.updatedAt || task.createdAt)) / 3_600_000;
    if (Number.isFinite(ageHours) && ageHours >= opts.olderThanHours) {
      return `stale todo (${ageHours.toFixed(1)}h >= ${opts.olderThanHours}h)`;
    }
  }
  return undefined;
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log([
      'Usage: tsx scripts/reconcile_board.ts [options]',
      '',
      'Options:',
      '  --db <path>               Path to board.db (default: db/board.db)',
      '  --archive <id[,id2]>      Archive specific task ID(s)',
      '  --archive-explain-noise   Archive `todo` tasks matching explain-only chat phrasing',
      '  --archive-stale-todo      Archive `todo` tasks older than --older-than-hours',
      '  --archive-ideation-noise  Archive older/duplicate `Ideation proposals ...` stubs (keeping newest)',
      '  --older-than-hours <N>    Stale threshold in hours (default: 24)',
      '  --apply                   Apply changes (without this flag, runs read-only dry-run)',
      '  -h, --help                Show this help message',
    ].join('\n'));
    return;
  }

  const store = new BoardStore(opts.dbPath);
  try {
    const tasks = store.list();
    const counts: Record<string, number> = {};
    for (const t of tasks) counts[t.status] = (counts[t.status] ?? 0) + 1;

    console.log(`Board: ${opts.dbPath} (${tasks.length} total)`);
    console.log(`Status counts: ${JSON.stringify(counts)}`);

    const active = tasks.filter((t) => t.status === 'todo' || t.status === 'running' || t.status === 'awaiting_approval');
    if (active.length === 0) {
      console.log('No todo / running / awaiting_approval tasks found.');
    } else {
      console.log('\nActive / Queued Tasks:');
      for (const t of active) {
        const flag = isExplainOnlyTurn(t.title) || isExplainOnlyTurn(t.description ?? '') ? ' [explain-noise]' : '';
        console.log(`  - ${t.id} (${t.status}, ${t.app}, updated ${t.updatedAt}): ${t.title}${flag}`);
      }
    }

    const nowMs = Date.now();
    const newestIdeationId = [...tasks]
      .filter((t) => (t.status === 'backlog' || t.status === 'todo') && (t.createdBy === 'agent:ideation' || /^Ideation proposals\b/i.test(t.title)))
      .sort((a, b) => Date.parse(b.createdAt || '') - Date.parse(a.createdAt || ''))[0]?.id;
    const candidates = tasks
      .map((t) => ({ task: t, reason: reasonToArchive(t, opts, nowMs, newestIdeationId) }))
      .filter((x): x is { task: BoardTask; reason: string } => Boolean(x.reason));

    if (candidates.length === 0) {
      console.log('\nNo tasks matched archival criteria.');
      return;
    }

    console.log(`\nMatched ${candidates.length} task(s) to archive (${opts.apply ? 'APPLYING' : 'DRY-RUN'}):`);
    for (const { task, reason } of candidates) {
      console.log(`  - ${task.id} (${task.status}): ${task.title} — ${reason}`);
      if (opts.apply) {
        store.update(
          task.id,
          {
            status: 'archived',
            note: `Reconciled via scripts/reconcile_board.ts: ${reason}`,
          },
          nowMs
        );
      }
    }
    if (!opts.apply) {
      console.log('\nRe-run with --apply to archive these tasks.');
    }
  } finally {
    store.close();
  }
}

main();
