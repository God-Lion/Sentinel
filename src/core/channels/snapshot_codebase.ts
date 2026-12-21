import fs from 'node:fs';
import path from 'node:path';
import { graphifyClientFor } from '../tools/graphify/client.js';

const CODEBASE_IGNORED = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
  '.venv',
  '__pycache__',
]);
const CODEBASE_NOTABLE_SCRIPTS = ['start', 'build', 'test', 'typecheck', 'colab:update'];
const codebaseCache = new Map<string, { at: number; brief: string[]; full: string[] }>();

function listDirNames(dir: string): Array<{ name: string; isDir: boolean }> {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => !CODEBASE_IGNORED.has(e.name))
      .map((e) => ({ name: e.name, isDir: e.isDirectory() }))
      .sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
  } catch {
    return [];
  }
}

function formatEntryList(entries: Array<{ name: string; isDir: boolean }>, max: number): string {
  const shown = entries.slice(0, max).map((e) => (e.isDir ? `${e.name}/` : e.name));
  return entries.length > max ? `${shown.join(', ')}, ... (+${entries.length - max} more)` : shown.join(', ');
}

function readPackageSummary(abs: string, cleanText: (value: unknown, max: number) => string): string {
  const pkgPath = path.join(abs, 'package.json');
  if (!fs.existsSync(pkgPath)) return '';
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as {
      name?: string;
      description?: string;
      scripts?: Record<string, string>;
    };
    const scripts = CODEBASE_NOTABLE_SCRIPTS.filter((s) => pkg.scripts && typeof pkg.scripts[s] === 'string');
    const desc = pkg.description ? ` — ${cleanText(pkg.description, 120)}` : '';
    return `Project: ${pkg.name || path.basename(abs)}${desc}${scripts.length ? ` (scripts: ${scripts.join(', ')})` : ''}.`;
  } catch {
    return '';
  }
}

function appendGraphSummary(abs: string, briefLines: string[], fullLines: string[]): void {
  const graphExists =
    fs.existsSync(path.join(abs, 'graphify-out', 'graph.json')) ||
    fs.existsSync(path.join(abs, 'src', 'graphify-out', 'graph.json'));
  if (!graphExists) return;
  const stats = graphifyClientFor(abs).getStatsSync();
  if (!stats) return;
  const graphSummary = `Code graph (graphify): ${stats.totalNodes} nodes, ${stats.totalEdges} edges, ${stats.totalCommunities} communities.`;
  briefLines.push(graphSummary);
  fullLines.push(graphSummary);
  if (stats.godNodes.length > 0) {
    fullLines.push(
      `Key hubs: ${stats.godNodes
        .slice(0, 10)
        .map((g) => `${g.label} (${g.source_file})`)
        .join(', ')}.`
    );
  }
}

export function describeConnectedCodebase(
  root: string,
  detail: 'brief' | 'full',
  now: number,
  cleanText: (value: unknown, max: number) => string
): string[] | undefined {
  try {
    const abs = path.resolve(root);
    const hit = codebaseCache.get(abs);
    if (hit && now - hit.at < 30_000) {
      return detail === 'full' ? hit.full : hit.brief;
    }

    if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) {
      const empty = [`Workspace root (${abs}) does not exist yet.`];
      codebaseCache.set(abs, { at: now, brief: empty, full: empty });
      return empty;
    }

    const top = listDirNames(abs);
    if (top.length === 0) {
      const empty = [`Workspace root (${abs}) is currently empty (no source files yet).`];
      codebaseCache.set(abs, { at: now, brief: empty, full: empty });
      return empty;
    }

    const briefLines: string[] = [];
    const fullLines: string[] = [];
    const pkgSummary = readPackageSummary(abs, cleanText);
    if (pkgSummary) {
      briefLines.push(pkgSummary);
      fullLines.push(pkgSummary);
    }

    briefLines.push(`Top-level (${top.length}): ${formatEntryList(top, 12)}.`);
    fullLines.push(`Root: ${abs}. Top-level (${top.length}): ${formatEntryList(top, 25)}.`);

    const srcEntries = listDirNames(path.join(abs, 'src'));
    if (srcEntries.length > 0) {
      fullLines.push(`src/: ${formatEntryList(srcEntries, 15)}.`);
      const coreEntries = listDirNames(path.join(abs, 'src', 'core'));
      if (coreEntries.length > 0) {
        fullLines.push(`src/core/: ${formatEntryList(coreEntries, 25)}.`);
      }
    }

    appendGraphSummary(abs, briefLines, fullLines);
    codebaseCache.set(abs, { at: now, brief: briefLines, full: fullLines });
    return detail === 'full' ? fullLines : briefLines;
  } catch {
    return undefined;
  }
}
