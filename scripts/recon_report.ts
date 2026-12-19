/**
 * How much of what runs spend goes on finding their way around (listing folders, reading files, searching notes)?
 *
 *   npx tsx scripts/recon_report.ts [runs=30] [profile]
 *
 * Reads the latest finished runs from db/improvement.db (it only reads) and prints exploration's share of their tokens, with the
 * verdict on pre-grounding agents with the code graph. Runs recorded before the meter counted this have no figure and are skipped.
 */
import { join } from 'node:path';
import { ImprovementStore } from '../src/core/improvement/store.js';
import { getDbDir } from '../src/core/utils/sqlite_file.js';

const limit = Number(process.argv[2]) > 0 ? Number(process.argv[2]) : 30;
const profile = process.argv[3];
const store = new ImprovementStore(process.env.PIPELINE_IMPROVEMENT_DB?.trim() || join(getDbDir(), 'improvement.db'));
const rows = store.recentRunsAll(limit * 4, { excludeSelfMaintenance: true }).filter((r) => (!profile || r.profile === profile) && typeof r.usage?.reconTokens === 'number' && (r.usage?.totalTokens ?? 0) > 0).slice(0, limit);

if (rows.length === 0) {
  console.log('No run has an exploration figure yet: the meter records it from now on, so run some tasks first.');
  process.exit(0);
}

const total = rows.reduce((n, r) => n + (r.usage?.totalTokens ?? 0), 0);
const recon = rows.reduce((n, r) => n + (r.usage?.reconTokens ?? 0), 0);
const calls = rows.reduce((n, r) => n + (r.usage?.reconCalls ?? 0), 0);
const share = total ? recon / total : 0;

console.log(`${rows.length} runs with exploration figures${profile ? ` (profile ${profile})` : ''}${rows.length < 20 ? ', fewer than the 20-30 that make this trustworthy' : ''}`);
console.log(`total ${total} tokens, exploration ${recon} tokens in ${calls} model calls = ${(share * 100).toFixed(1)}%`);
console.log(
  share < 0.15
    ? 'verdict: under 15%. Exploring is cheap; do not pre-ground.'
    : share <= 0.3
      ? 'verdict: 15-30%. Pre-ground selectively (top entry points, for the complex archetypes).'
      : 'verdict: over 30%. Exploring is a real cost; pre-ground with a graph subgraph in the briefing.',
);
