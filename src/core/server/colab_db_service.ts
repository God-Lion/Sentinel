/**
 * Managed backend service for pulling and exporting Colab SQLite databases via `scripts/pull_colab_db.py`.
 *
 * Security boundaries:
 * - Hardcodes `scripts/pull_colab_db.py`; never accepts arbitrary shell commands or raw CLI flags from callers.
 * - Spawns Python with `shell: false` and sanitizes all captured stdout/stderr via `redactCwe532Secrets`.
 * - Stages outputs in `colab-db/` only; never modifies or overwrites live `db/*.db` files.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import * as path from 'node:path';
import { ServiceError } from '../execution/errors.js';
import { getWorkspaceRoot } from '../runtime/tools.js';
import { redactCwe532Secrets } from '../telemetry/log_sanitizer.js';
import { buildTarGzBuffer } from '../utils/session_export.js';

type TarEntry = Parameters<typeof buildTarGzBuffer>[0][number];

export type ColabDbSourceMode = 'ssh' | 'drive' | 'archive';
export type ColabDbExportFormat = 'bundle' | 'json' | 'summary';
export type ColabDbJobStatus = 'running' | 'succeeded' | 'failed';

export interface ColabDbPullRequest {
  mode?: ColabDbSourceMode;
  session?: string;
  remoteDbDir?: string;
  force?: boolean;
  sourceDir?: string;
  sourceArchive?: string;
  cleanupStage?: boolean;
}

export interface ColabDbDatabaseSummary {
  database: string;
  source_path?: string;
  raw_file?: string;
  json_file?: string | null;
  integrity: string;
  table_counts: Record<string, number>;
  total_rows: number;
  source_size_bytes?: number;
  snapshot_size_bytes?: number;
  snapshot_sha256?: string;
  error?: string;
  table_errors?: Record<string, string>;
}

export interface ColabDbParsedReport {
  pulled_at: string;
  source: string;
  totals: {
    databases_found: number;
    exported: number;
    integrity_ok: number;
    with_errors: number;
    total_rows: number;
  };
  databases: ColabDbDatabaseSummary[];
  errors: Array<{ database: string; error: string }>;
}

export interface ColabDbJob {
  id: string;
  syncEpoch: number;
  status: ColabDbJobStatus;
  mode: ColabDbSourceMode;
  startedAt: string;
  finishedAt?: string;
  exitCode?: number | null;
  error?: string;
  logs: string[];
  report?: ColabDbParsedReport | null;
}

export interface ColabDbStatusResponse {
  enabled: boolean;
  syncEpoch: number;
  pythonAvailable: boolean;
  pythonCommand: string | null;
  scriptPath: string;
  outDir: string;
  activeJob: ColabDbJob | null;
  lastJob: ColabDbJob | null;
  report: ColabDbParsedReport | null;
  summaryAvailable: boolean;
  exportable: boolean;
}

export interface ColabDbExportPayload {
  contentType: string;
  fileName: string;
  bytes: Buffer;
  sha256: string;
}

export interface ColabDbRunner {
  detectPython(): string | null;
  run(
    command: string,
    args: string[],
    options: { cwd: string; timeoutMs: number; onLine: (line: string) => void }
  ): Promise<{ exitCode: number | null; timedOut?: boolean }>;
}

export interface ColabDbServiceOptions {
  rootDir?: string;
  outDir?: string;
  env?: NodeJS.ProcessEnv;
  runner?: ColabDbRunner;
  now?: () => Date;
}

const SESSION_RE = /^[A-Za-z0-9._-]{1,80}$/;
const REMOTE_DIR_RE = /^\/[A-Za-z0-9._/@-]+$/;
const ARCHIVE_SUFFIX_RE = /\.(tar\.gz|tgz)$/i;
const MAX_LOG_LINES = 200;
const DEFAULT_TIMEOUT_MS = 180_000;

export function isColabDbEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.PIPELINE_COLAB_DB_ENABLED?.trim().toLowerCase();
  if (!raw) return true;
  return !['0', 'false', 'off', 'no'].includes(raw);
}

function timeoutMsFromEnv(env: NodeJS.ProcessEnv): number {
  const raw = Number(env.PIPELINE_COLAB_DB_TIMEOUT_MS);
  if (Number.isFinite(raw) && raw >= 5_000 && raw <= 900_000) return Math.floor(raw);
  return DEFAULT_TIMEOUT_MS;
}

function allowedRootsFromEnv(env: NodeJS.ProcessEnv): string[] {
  const raw = env.PIPELINE_COLAB_DB_ALLOWED_ROOTS?.trim();
  if (!raw) return [];
  return raw
    .split(/[;,]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => path.resolve(entry));
}

function isWithinRoot(candidate: string, root: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertSafeLocalPath(
  rawPath: string,
  label: string,
  kind: 'dir' | 'archive',
  allowedRoots: readonly string[]
): string {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes('\0')) {
    throw new ServiceError(400, `${label} is required and must be a valid path.`);
  }
  const segments = trimmed.split(/[\\/]+/);
  if (segments.includes('..')) {
    throw new ServiceError(400, `${label} must not contain parent-directory traversal ("..").`);
  }
  const resolved = path.resolve(trimmed);
  if (allowedRoots.length > 0 && !allowedRoots.some((root) => isWithinRoot(resolved, root))) {
    throw new ServiceError(403, `${label} is outside PIPELINE_COLAB_DB_ALLOWED_ROOTS.`);
  }
  if (!existsSync(resolved)) {
    throw new ServiceError(400, `${label} does not exist: ${trimmed}`);
  }
  const stat = statSync(resolved);
  if (kind === 'dir' && !stat.isDirectory()) {
    throw new ServiceError(400, `${label} must be an existing directory.`);
  }
  if (kind === 'archive' && (!stat.isFile() || !ARCHIVE_SUFFIX_RE.test(resolved))) {
    throw new ServiceError(400, `${label} must be an existing .tar.gz or .tgz file.`);
  }
  return resolved;
}

function createDefaultRunner(): ColabDbRunner {
  let cachedPython: string | null | undefined;
  return {
    detectPython(): string | null {
      if (cachedPython !== undefined) return cachedPython;
      const candidates = process.platform === 'win32' ? ['python', 'py', 'python3'] : ['python3', 'python'];
      for (const cmd of candidates) {
        const res = spawnSync(cmd, ['--version'], { encoding: 'utf8', windowsHide: true, timeout: 4_000 });
        if (!res.error && res.status === 0) {
          cachedPython = cmd;
          return cmd;
        }
      }
      cachedPython = null;
      return null;
    },
    run(command, args, options) {
      return new Promise((resolve, reject) => {
        const child = spawn(command, args, {
          cwd: options.cwd,
          shell: false,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let timedOut = false;
        const timer = setTimeout(() => {
          timedOut = true;
          child.kill('SIGTERM');
        }, options.timeoutMs);

        const consume = (stream: NodeJS.ReadableStream | null, prefix: string) => {
          if (!stream) return;
          let buffer = '';
          stream.on('data', (chunk: Buffer | string) => {
            buffer += chunk.toString();
            const parts = buffer.split(/\r?\n/);
            buffer = parts.pop() ?? '';
            for (const line of parts) {
              if (line.trim()) options.onLine(prefix ? `${prefix}${line}` : line);
            }
          });
          stream.on('end', () => {
            if (buffer.trim()) options.onLine(prefix ? `${prefix}${buffer}` : buffer);
          });
        };

        consume(child.stdout, '');
        consume(child.stderr, '[stderr] ');

        child.on('error', (err) => {
          clearTimeout(timer);
          reject(err);
        });
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ exitCode: code, timedOut });
        });
      });
    },
  };
}

function collectBundleEntries(outDir: string): TarEntry[] {
  const entries: TarEntry[] = [];
  const addFile = (fullPath: string, archiveName: string) => {
    if (!existsSync(fullPath)) return;
    const stat = statSync(fullPath);
    if (!stat.isFile()) return;
    entries.push({
      name: archiveName,
      data: readFileSync(fullPath),
      mtimeSec: Math.floor(stat.mtimeMs / 1000),
    });
  };

  addFile(path.join(outDir, 'parsed_db.json'), 'parsed_db.json');
  addFile(path.join(outDir, 'summary.md'), 'summary.md');

  for (const sub of ['json', 'raw']) {
    const dir = path.join(outDir, sub);
    if (!existsSync(dir)) continue;
    const names = readdirSync(dir).sort();
    for (const name of names) {
      addFile(path.join(dir, name), `${sub}/${name}`);
    }
  }
  return entries;
}

export class ColabDbService {
  private readonly rootDir: string;
  private readonly outDir: string;
  private readonly scriptPath: string;
  private readonly env: NodeJS.ProcessEnv;
  private readonly runner: ColabDbRunner;
  private readonly now: () => Date;
  private readonly jobs = new Map<string, ColabDbJob>();
  private activeJobId: string | null = null;
  private lastJobId: string | null = null;
  private syncEpoch = 0;

  constructor(options: ColabDbServiceOptions = {}) {
    this.rootDir = path.resolve(options.rootDir ?? getWorkspaceRoot());
    this.outDir = path.resolve(options.outDir ?? path.join(this.rootDir, 'colab-db'));
    this.scriptPath = path.join(this.rootDir, 'scripts', 'pull_colab_db.py');
    this.env = options.env ?? process.env;
    this.runner = options.runner ?? createDefaultRunner();
    this.now = options.now ?? (() => new Date());
  }

  readReport(): ColabDbParsedReport | null {
    const reportPath = path.join(this.outDir, 'parsed_db.json');
    if (!existsSync(reportPath)) return null;
    try {
      return JSON.parse(readFileSync(reportPath, 'utf8')) as ColabDbParsedReport;
    } catch {
      return null;
    }
  }

  getStatus(): ColabDbStatusResponse {
    const pythonCommand = this.runner.detectPython();
    const report = this.readReport();
    const summaryAvailable = existsSync(path.join(this.outDir, 'summary.md'));
    const exportable = Boolean(report) || summaryAvailable || collectBundleEntries(this.outDir).length > 0;
    return {
      enabled: isColabDbEnabled(this.env),
      syncEpoch: this.syncEpoch,
      pythonAvailable: Boolean(pythonCommand),
      pythonCommand,
      scriptPath: this.scriptPath,
      outDir: this.outDir,
      activeJob: this.activeJobId ? this.cloneJob(this.jobs.get(this.activeJobId)) : null,
      lastJob: this.lastJobId ? this.cloneJob(this.jobs.get(this.lastJobId)) : null,
      report,
      summaryAvailable,
      exportable,
    };
  }

  getJob(id: string): ColabDbJob | null {
    return this.cloneJob(this.jobs.get(id));
  }

  buildScriptArgs(req: ColabDbPullRequest): { mode: ColabDbSourceMode; args: string[] } {
    const mode: ColabDbSourceMode = req.mode ?? 'ssh';
    if (!['ssh', 'drive', 'archive'].includes(mode)) {
      throw new ServiceError(400, `Unsupported source mode: ${String(mode)}. Expected ssh, drive, or archive.`);
    }
    const args: string[] = [this.scriptPath, '--out-dir', this.outDir];
    const allowedRoots = allowedRootsFromEnv(this.env);

    if (mode === 'ssh') {
      const session = (req.session ?? 'agent-pipline').trim();
      if (!SESSION_RE.test(session)) {
        throw new ServiceError(400, 'Invalid Colab session name (use letters, digits, ".", "_", "-").');
      }
      const remoteDbDir = (req.remoteDbDir ?? '/content/agent_pipline/db').trim();
      if (!REMOTE_DIR_RE.test(remoteDbDir) || remoteDbDir.includes('..')) {
        throw new ServiceError(400, 'Invalid remote DB directory path.');
      }
      args.push('--session', session, '--remote-db-dir', remoteDbDir);
      args.push(req.force === false ? '--no-force' : '--force');
    } else if (mode === 'drive') {
      const resolvedDir = assertSafeLocalPath(req.sourceDir ?? '', 'sourceDir', 'dir', allowedRoots);
      args.push('--source-dir', resolvedDir);
    } else {
      const resolvedArchive = assertSafeLocalPath(req.sourceArchive ?? '', 'sourceArchive', 'archive', allowedRoots);
      args.push('--source-archive', resolvedArchive);
    }

    if (req.cleanupStage !== false) {
      args.push('--cleanup-stage');
    }
    return { mode, args };
  }

  startPull(req: ColabDbPullRequest): ColabDbJob {
    if (!isColabDbEnabled(this.env)) {
      throw new ServiceError(403, 'Colab DB pull is disabled by PIPELINE_COLAB_DB_ENABLED.');
    }
    if (this.activeJobId) {
      throw new ServiceError(409, 'A Colab DB pull job is already running.', {
        details: { activeJobId: this.activeJobId },
      });
    }
    if (!existsSync(this.scriptPath)) {
      throw new ServiceError(500, `Script not found: ${this.scriptPath}`);
    }
    const pythonCommand = this.runner.detectPython();
    if (!pythonCommand) {
      throw new ServiceError(503, 'Python runtime is not available on PATH.');
    }

    const { mode, args } = this.buildScriptArgs(req);
    const id = `colab-db-${randomUUID().slice(0, 8)}`;
    const epoch = ++this.syncEpoch;
    const job: ColabDbJob = {
      id,
      syncEpoch: epoch,
      status: 'running',
      mode,
      startedAt: this.now().toISOString(),
      logs: [],
    };
    this.jobs.set(id, job);
    this.activeJobId = id;
    this.lastJobId = id;

    const timeoutMs = timeoutMsFromEnv(this.env);
    void this.executeJob(job, pythonCommand, args, timeoutMs);
    return this.cloneJob(job)!;
  }

  buildExport(format: ColabDbExportFormat): ColabDbExportPayload {
    if (format === 'json') {
      const reportPath = path.join(this.outDir, 'parsed_db.json');
      if (!existsSync(reportPath)) {
        throw new ServiceError(404, 'No pulled Colab DB manifest found. Run a pull first.');
      }
      const bytes = readFileSync(reportPath);
      return {
        contentType: 'application/json; charset=utf-8',
        fileName: 'colab-db-parsed.json',
        bytes,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    }

    if (format === 'summary') {
      const summaryPath = path.join(this.outDir, 'summary.md');
      if (!existsSync(summaryPath)) {
        throw new ServiceError(404, 'No pulled Colab DB summary found. Run a pull first.');
      }
      const bytes = readFileSync(summaryPath);
      return {
        contentType: 'text/markdown; charset=utf-8',
        fileName: 'colab-db-summary.md',
        bytes,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      };
    }

    const entries = collectBundleEntries(this.outDir);
    if (entries.length === 0) {
      throw new ServiceError(404, 'No pulled Colab DB files found in colab-db/. Run a pull first.');
    }
    const bytes = buildTarGzBuffer(entries);
    const stamp = this.now().toISOString().replace(/[:.]/g, '-');
    return {
      contentType: 'application/gzip',
      fileName: `colab-db-${stamp}.tar.gz`,
      bytes,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  }

  private async executeJob(job: ColabDbJob, pythonCommand: string, args: string[], timeoutMs: number): Promise<void> {
    const appendLog = (raw: string) => {
      const sanitized = redactCwe532Secrets(raw);
      job.logs.push(sanitized);
      if (job.logs.length > MAX_LOG_LINES) job.logs.splice(0, job.logs.length - MAX_LOG_LINES);
    };
    try {
      const result = await this.runner.run(pythonCommand, args, {
        cwd: this.rootDir,
        timeoutMs,
        onLine: appendLog,
      });
      job.exitCode = result.exitCode;
      job.finishedAt = this.now().toISOString();
      job.report = this.readReport();
      if (result.timedOut) {
        job.status = 'failed';
        job.error = `Pull timed out after ${Math.round(timeoutMs / 1000)}s.`;
      } else if (result.exitCode === 0) {
        job.status = 'succeeded';
      } else {
        job.status = 'failed';
        job.error = `pull_colab_db.py exited with code ${result.exitCode ?? 'unknown'}.`;
      }
    } catch (err) {
      job.finishedAt = this.now().toISOString();
      job.status = 'failed';
      job.error = redactCwe532Secrets(err instanceof Error ? err.message : String(err));
      appendLog(`[error] ${job.error}`);
    } finally {
      if (this.activeJobId === job.id) {
        this.activeJobId = null;
      }
    }
  }

  private cloneJob(job: ColabDbJob | undefined): ColabDbJob | null {
    if (!job) return null;
    return { ...job, logs: [...job.logs] };
  }
}
