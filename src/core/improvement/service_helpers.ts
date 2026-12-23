import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { spawn } from 'node:child_process';
import type { ProfileAdmin } from '../server/app_directory.js';
import type { WriteProvenance } from '../security/provenance.js';
import type { Proposal, RunStat } from './store.js';

export const isDirectory = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** The file's text, or '' when it does not exist (a new file) or is not a file at all (a directory reads as empty, not as EISDIR). */
export const readFileIfPresent = (p: string): string => (existsSync(p) && !isDirectory(p) ? readFileSync(p, 'utf8') : '');

/** What an engine upgrade is shown for a directory target: the `.ts` files in it, so a proposal can name one. */
export function engineDirectoryListing(target: string, fullPath: string): string {
  const base = target.replace(/\/+$/, '');
  const files = readdirSync(fullPath, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name))
    .map((entry) => `${base}/${entry.name}`)
    .sort();
  return [
    `// "${target}" is a directory, not a file. An engine upgrade must name one file. Files in it:`,
    ...files.map((f) => `//   ${f}`),
  ].join('\n');
}

/** The profile the improving agents live in. It cannot be improved by itself. */
export const IMPROVER_PROFILE = 'improver';

/** What the service needs of the profile directory; `ProfileManager` provides it. */
export type ProfileAccess = Pick<ProfileAdmin, 'overview' | 'validate' | 'routePlans' | 'readFile' | 'saveFile' | 'removeFile' | 'reload'>;

export interface RoutingProposalInput {
  profile: string;
  /** `workflows/<id>/pipeline.yaml`. */
  target: string;
  /** The `routing:` block as the agent proposes it, and nothing else of the file. */
  routing: string;
  rationale: string;
  /** What the proposer was shown. */
  evidence?: unknown;
}

/** What a validation of a proposal found. */
export interface Judgement {
  errors: string[];
  warnings: string[];
  large: boolean;
  changedLines: number;
}

export const LOSSES_SHOWN = 8;
export const CORPUS_RUNS = 60;
export const ROUTING_RUNS = 200;
export const RECENT_RUNS = 40;

export interface PromptProposalInput {
  profile: string;
  /** `agents/<name>.md`. */
  target: string;
  /** The whole file as the agent proposes it. */
  newContent: string;
  rationale: string;
  /** What the proposer was shown. */
  evidence?: unknown;
}

/** The file's own line endings, so a proposal that arrives with others does not turn the whole file into one big change. */
export function matchLineEndings(base: string, proposed: string): string {
  const lf = proposed.replace(/\r\n/g, '\n');
  return base.includes('\r\n') ? lf.replace(/\n/g, '\r\n') : lf;
}

export const lineFeeds = (text: string): string => text.replace(/\r\n/g, '\n');

export const errorText = (err: unknown): string => (err as { message?: string })?.message ?? String(err);

/** Arguments that can carry neither a shell metacharacter nor a space; proposal-derived names and paths are checked against it. */
const SAFE_PNPM_ARG = /^[A-Za-z0-9_:.@/\\=-]+$/;

export interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

const MAX_CAPTURED_CHARS = 1024 * 1024;

export function pnpm(args: string[], cwd: string): Promise<CommandResult> {
  const unsafe = args.find((a) => !SAFE_PNPM_ARG.test(a));
  if (unsafe !== undefined) return Promise.resolve({ status: 1, stdout: '', stderr: `Refused: '${unsafe}' is not a safe command argument` });
  return new Promise((resolve) => {
    const stdio: ['ignore', 'pipe', 'pipe'] = ['ignore', 'pipe', 'pipe'];
    const child =
      process.platform === 'win32' ? spawn(['pnpm', ...args].join(' '), { cwd, shell: true, stdio }) : spawn('pnpm', args, { cwd, stdio });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => void (stdout.length < MAX_CAPTURED_CHARS && (stdout += chunk)));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => void (stderr.length < MAX_CAPTURED_CHARS && (stderr += chunk)));
    child.on('error', (err) => resolve({ status: null, stdout, stderr: stderr || errorText(err) }));
    child.on('close', (status) => resolve({ status, stdout, stderr }));
  });
}

export class ApplyQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task);
    this.tail = result.catch(() => undefined);
    return result;
  }
}

export interface RunSummary {
  runs: number;
  failed: number;
  retried: number;
  averageAttempts?: number;
}

export interface ChangeEffect {
  window: number;
  appliedAt: number;
  before: RunSummary;
  after: RunSummary;
}

export const summarizeRuns = (runs: readonly RunStat[]): RunSummary => {
  const attempts = runs.map((r) => r.attempts).filter((n): n is number => typeof n === 'number');
  return {
    runs: runs.length,
    failed: runs.filter((r) => r.status === 'FAILED_EXECUTION' || r.gatePassed === false).length,
    retried: runs.filter((r) => (r.attempts ?? 1) > 1).length,
    averageAttempts: attempts.length > 0 ? Math.round((attempts.reduce((a, b) => a + b, 0) / attempts.length) * 100) / 100 : undefined,
  };
};

export interface Evidence {
  profile: string;
  agent: string;
  target: string;
  base: string;
  own: boolean;
  text: string;
  runs: number;
}

export interface RoutingEvidence {
  profile: string;
  workflow: string;
  target: string;
  block: string;
  own: boolean;
  text: string;
  runs: number;
}

export interface ToolsContext {
  repoRoot: string;
  operationNames: () => string[];
}

export interface ToolEvidence {
  profile: string;
  text: string;
  runs: number;
  existing: string[];
}

export interface ApplyProposalOptions {
  decidedBy?: string;
  note?: string;
  autoRestart?: boolean;
  skipQualityGate?: boolean;
  /** Validate and commit inside a disposable Git worktree, merging via `--ff-only` when green. */
  useWorktree?: boolean;
  provenance?: WriteProvenance;
}

/** Extracts source and test file content from a level 3 proposal, either from evidence or the patch text. */
export function extractToolFiles(proposal: Proposal, name: string): { source: string; test: string } {
  const ev = proposal.evidence as { tool?: { source?: string; test?: string } } | undefined;
  if (ev?.tool?.source && ev?.tool?.test) {
    return { source: ev.tool.source, test: ev.tool.test };
  }
  const patch = proposal.newContent;
  const sourcePath = `src/core/app/ops/${name}.ts`;
  const testPath = `test/${name}.test.ts`;

  const extractFromDiff = (fileRelPath: string): string => {
    const header = `diff --git a/${fileRelPath} b/${fileRelPath}`;
    const start = patch.indexOf(header);
    if (start < 0) throw new Error(`Patch does not contain section for ${fileRelPath}`);
    const nextStart = patch.indexOf('diff --git', start + header.length);
    const chunk = nextStart >= 0 ? patch.slice(start, nextStart) : patch.slice(start);
    const lines = chunk.split('\n');
    const out: string[] = [];
    let inHunk = false;
    for (const line of lines) {
      if (line.startsWith('@@')) {
        inHunk = true;
        continue;
      }
      if (inHunk) {
        if (line.startsWith('+') && !line.startsWith('+++')) {
          out.push(line.slice(1));
        } else if (line.startsWith(' ') && !line.startsWith('---')) {
          out.push(line.slice(1));
        }
      }
    }
    return out.join('\n');
  };

  return {
    source: extractFromDiff(sourcePath),
    test: extractFromDiff(testPath),
  };
}
