/**
 * Cleans the history a runaway self-reflection loop left behind (see src/core/improvement/self_maintenance.ts):
 *   - improvement.db: the run_stats rows of the self-maintenance runs (profile `improver`, route REFLECT_PROMPT, `reflect-`/`auto-heal-` ids)
 *   - lessons.db: the lessons those runs produced and the syntheses made from them; the other automatic lessons are marked unverified
 *
 * Dry run by default: it only counts. `--apply` first copies each file to db/backup/<name>.<timestamp>.db, then changes it.
 * Stop the server first; a running server keeps its own connection open.
 *
 *   npx tsx scripts/purge_self_maintenance.ts            # count only
 *   npx tsx scripts/purge_self_maintenance.ts --apply    # back up, then clean
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import Database from 'better-sqlite3';
import { ImprovementStore } from '../src/core/improvement/store.js';
import { LessonStore } from '../src/core/memory/lessons.js';
import { SELF_MAINTENANCE_SQL } from '../src/core/improvement/self_maintenance.js';

const apply = process.argv.includes('--apply');
const dir = process.env.PIPELINE_DB_DIR?.trim() || 'db';
const improvementFile = process.env.PIPELINE_IMPROVEMENT_DB?.trim() || join(dir, 'improvement.db');
const lessonsFile = process.env.PIPELINE_LESSONS_DB?.trim() || join(dir, 'lessons.db');

const count = (file: string, sql: string): number => {
  const db = new Database(file, { readonly: true });
  try {
    return (db.prepare(sql).get() as { n: number }).n;
  } finally {
    db.close();
  }
};

const backup = (file: string): string => {
  const target = join(dir, 'backup');
  mkdirSync(target, { recursive: true });
  const name = basename(file).replace(/\.db$/, '');
  const to = join(target, `${name}.${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
  copyFileSync(file, to);
  return to;
};

if (existsSync(improvementFile)) {
  const total = count(improvementFile, 'SELECT COUNT(*) AS n FROM run_stats');
  const junk = count(improvementFile, `SELECT COUNT(*) AS n FROM run_stats WHERE ${SELF_MAINTENANCE_SQL}`);
  console.log(`${improvementFile}: ${junk} of ${total} run_stats rows are self-maintenance runs`);
  if (apply && junk > 0) {
    console.log(`  backup: ${backup(improvementFile)}`);
    const store = new ImprovementStore(improvementFile);
    console.log(`  removed ${store.purgeSelfMaintenanceRuns()} rows`);
    store.close();
  }
} else {
  console.log(`${improvementFile}: not found, skipped`);
}

if (existsSync(lessonsFile)) {
  const total = count(lessonsFile, 'SELECT COUNT(*) AS n FROM lessons');
  const junk = count(
    lessonsFile,
    `SELECT COUNT(*) AS n FROM lessons WHERE route = 'REFLECT_PROMPT' OR (route = 'synthesized-directive' AND (text LIKE '%targetDirectory%' OR text LIKE '%target directory%' OR title LIKE '%target directory%'))`
  );
  console.log(`${lessonsFile}: ${junk} of ${total} lessons come from self-maintenance runs`);
  if (apply) {
    console.log(`  backup: ${backup(lessonsFile)}`);
    const store = new LessonStore(lessonsFile);
    console.log(`  removed ${store.purgeSelfMaintenance()} lessons, marked ${store.markAutomaticUnverified()} automatic lessons unverified`);
    store.close();
  }
} else {
  console.log(`${lessonsFile}: not found, skipped`);
}

if (!apply) console.log('\nDry run: nothing was changed. Run again with --apply (with the server stopped) to clean.');
