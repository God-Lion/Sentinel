/**
 * Deterministic Colab / local session-state bundle exporter.
 *
 * Packages a sanitized `.tar.gz` archive containing:
 *  - WAL-safe online SQLite snapshots of session databases (`board.db`, `chat.db`, `memory.db`, `lessons.db`,
 *    `preferences.db`, `run_state.db`, `schedules.db`, `improvement.db`)
 *  - Recent `logs/*.log` (and optional Colab `/content/{pipeline,ollama}.log`), size-capped and secret-redacted
 *  - Git repository state (`git status --short --branch`, `HEAD`, branch, recent commits)
 *  - A sanitized `manifest.json` with SHA-256 checksums and explicit secret exclusion metadata
 *
 * Never bundles `.env`, `.env.*`, `db/api-token`, `assistant.mcp.json`, private keys, or raw `process.env`.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { redactCwe532Secrets } from '../telemetry/log_sanitizer.js';
import { DB_DIR, checkpointDatabase, getDbDir } from './sqlite_file.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_SESSION_EXPORT_DIR = path.join(DB_DIR, 'exports');

/** Session SQLite databases eligible for export (explicit allowlist; excludes `api-token` and secrets). */
export const SESSION_DATABASE_ALLOWLIST = [
  'board.db',
  'chat.db',
  'memory.db',
  'lessons.db',
  'preferences.db',
  'run_state.db',
  'schedules.db',
  'improvement.db',
] as const;

export const EXCLUDED_SECRET_PATTERNS = [
  '.env',
  '.env.*',
  'db/api-token',
  'assistant.mcp.json',
  '*.key',
  '*.pem',
  '*-wal',
  '*-shm',
] as const;

const BUNDLE_FILE_RE = /^session-[A-Za-z0-9_.-]+\.tar\.gz$/;
const MAX_LOG_FILES = 10;
const MAX_LOG_BYTES_PER_FILE = 256 * 1024;

export type GitRunner = (cwd: string, args: string[]) => Promise<string>;

const defaultGitRunner: GitRunner = async (cwd, args) =>
  (await execFileAsync('git', args, { cwd, timeout: 10_000, maxBuffer: 2 * 1024 * 1024 })).stdout;

export interface ExportedDbEntry {
  name: string;
  archivePath: string;
  bytes: number;
  sha256: string;
}

export interface ExportedLogEntry {
  name: string;
  archivePath: string;
  bytes: number;
  truncated: boolean;
  sha256: string;
}

export interface ExportedGitState {
  available: boolean;
  branch: string;
  head: string;
  shortHead: string;
  dirtyFilesCount: number;
  statusLines: string[];
  recentCommits: Array<{ sha: string; date: string; subject: string }>;
}

export interface SessionBundleManifest {
  version: 1;
  bundleId: string;
  createdAt: string;
  label?: string;
  platform: string;
  nodeVersion: string;
  sanitized: true;
  excludedPatterns: readonly string[];
  git: ExportedGitState;
  databases: ExportedDbEntry[];
  logs: ExportedLogEntry[];
}

export interface SessionBundleResult {
  bundleId: string;
  fileName: string;
  filePath: string;
  bytes: number;
  sha256: string;
  manifest: SessionBundleManifest;
}

export interface SessionBundleSummary {
  bundleId: string;
  fileName: string;
  filePath: string;
  bytes: number;
  createdAt: string;
}

export interface ExportSessionBundleOptions {
  rootDir?: string;
  dbDir?: string;
  logsDir?: string;
  extraLogFiles?: string[];
  outputDir?: string;
  label?: string;
  keepCount?: number;
  maxLogFiles?: number;
  maxLogBytes?: number;
  now?: () => number;
  git?: GitRunner;
}

interface TarEntry {
  name: string;
  data: Buffer;
  mtimeSec: number;
}

const sha256Hex = (buf: Buffer): string => createHash('sha256').update(buf).digest('hex');

export function resolveSessionExportDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.PIPELINE_SESSION_EXPORT_DIR?.trim() || path.join(getDbDir(env), 'exports');
}

function makeBundleId(nowMs: number, label?: string): string {
  const stamp = new Date(nowMs).toISOString().replace(/[:.]/g, '-');
  const cleanLabel = label ? `-${label.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)}` : '';
  return `session-${stamp}${cleanLabel}`;
}

function writeOctal(buf: Buffer, value: number, offset: number, length: number): void {
  const octal = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, '0');
  buf.write(octal.slice(-(length - 1)), offset, length - 1, 'ascii');
  buf[offset + length - 1] = 0;
}

function splitTarPath(fullPath: string): { name: string; prefix: string } {
  const normalized = fullPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (Buffer.byteLength(normalized, 'utf8') <= 100) return { name: normalized, prefix: '' };
  const idx = normalized.lastIndexOf('/');
  if (idx > 0) {
    const prefix = normalized.slice(0, idx);
    const name = normalized.slice(idx + 1);
    if (Buffer.byteLength(prefix, 'utf8') <= 155 && Buffer.byteLength(name, 'utf8') <= 100) {
      return { name, prefix };
    }
  }
  return { name: normalized.slice(-100), prefix: '' };
}

/** Builds a POSIX ustar `.tar.gz` buffer without relying on external OS tar/zip binaries. */
export function buildTarGzBuffer(entries: readonly TarEntry[]): Buffer {
  const chunks: Buffer[] = [];
  for (const entry of entries) {
    const header = Buffer.alloc(512, 0);
    const { name, prefix } = splitTarPath(entry.name);
    header.write(name, 0, 100, 'utf8');
    writeOctal(header, 0o644, 100, 8);
    writeOctal(header, 0, 108, 8);
    writeOctal(header, 0, 116, 8);
    writeOctal(header, entry.data.length, 124, 12);
    writeOctal(header, entry.mtimeSec, 136, 12);
    header.fill(0x20, 148, 156); // spaces while computing header checksum
    header[156] = 0x30; // '0' regular file
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    if (prefix) header.write(prefix, 345, 155, 'utf8');

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    const chksum = sum.toString(8).padStart(6, '0');
    header.write(chksum, 148, 6, 'ascii');
    header[154] = 0;
    header[155] = 0x20;

    chunks.push(header, entry.data);
    const remainder = entry.data.length % 512;
    if (remainder !== 0) chunks.push(Buffer.alloc(512 - remainder, 0));
  }
  chunks.push(Buffer.alloc(1024, 0)); // two zero blocks end the tar stream
  return gzipSync(Buffer.concat(chunks), { level: 6 });
}

async function snapshotDatabases(
  dbDir: string,
  tmpDir: string,
  mtimeSec: number
): Promise<{ entries: ExportedDbEntry[]; tarEntries: TarEntry[] }> {
  const entries: ExportedDbEntry[] = [];
  const tarEntries: TarEntry[] = [];
  if (!existsSync(dbDir)) return { entries, tarEntries };

  for (const dbName of SESSION_DATABASE_ALLOWLIST) {
    const srcPath = path.join(dbDir, dbName);
    if (!existsSync(srcPath)) continue;
    const dstPath = path.join(tmpDir, dbName);
    // Flush WAL frames into the main DB file before taking the online backup snapshot
    checkpointDatabase(srcPath, 'PASSIVE');
    const db = new Database(srcPath, { readonly: true, timeout: 5000 });
    try {
      await db.backup(dstPath);
    } finally {
      db.close();
    }
    const data = readFileSync(dstPath);
    const archivePath = `db/${dbName}`;
    entries.push({ name: dbName, archivePath, bytes: data.length, sha256: sha256Hex(data) });
    tarEntries.push({ name: archivePath, data, mtimeSec });
  }
  return { entries, tarEntries };
}

function readTailSanitized(filePath: string, maxBytes: number): { data: Buffer; truncated: boolean } {
  const raw = readFileSync(filePath);
  const truncated = raw.length > maxBytes;
  const slice = truncated ? raw.subarray(raw.length - maxBytes) : raw;
  const sanitizedText = redactCwe532Secrets(slice.toString('utf8'));
  const prefix = truncated ? `[truncated to last ${maxBytes} bytes]\n` : '';
  return { data: Buffer.from(`${prefix}${sanitizedText}`, 'utf8'), truncated };
}

function collectRecentLogs(
  logsDir: string,
  extraLogFiles: readonly string[],
  maxFiles: number,
  maxBytes: number,
  mtimeSec: number
): { entries: ExportedLogEntry[]; tarEntries: TarEntry[] } {
  const candidates: Array<{ name: string; fullPath: string; mtimeMs: number }> = [];

  if (existsSync(logsDir)) {
    for (const file of readdirSync(logsDir)) {
      if (!file.endsWith('.log')) continue;
      const fullPath = path.join(logsDir, file);
      try {
        const st = statSync(fullPath);
        if (st.isFile()) candidates.push({ name: file, fullPath, mtimeMs: st.mtimeMs });
      } catch {
        // Skip unreadable log
      }
    }
  }

  for (const extra of extraLogFiles) {
    if (!extra || !existsSync(extra)) continue;
    try {
      const st = statSync(extra);
      if (!st.isFile()) continue;
      const base = path.basename(extra);
      const name = candidates.some((c) => c.name === base) ? `colab-${base}` : base;
      candidates.push({ name, fullPath: extra, mtimeMs: st.mtimeMs });
    } catch {
      // Optional external Colab log
    }
  }

  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const entries: ExportedLogEntry[] = [];
  const tarEntries: TarEntry[] = [];

  for (const file of candidates.slice(0, maxFiles)) {
    try {
      const { data, truncated } = readTailSanitized(file.fullPath, maxBytes);
      const archivePath = `logs/${file.name}`;
      entries.push({ name: file.name, archivePath, bytes: data.length, truncated, sha256: sha256Hex(data) });
      tarEntries.push({ name: archivePath, data, mtimeSec });
    } catch {
      // Skip unreadable file
    }
  }
  return { entries, tarEntries };
}

async function collectGitState(rootDir: string, git: GitRunner): Promise<ExportedGitState> {
  try {
    const [branchRaw, headRaw, shortHeadRaw, statusRaw, logRaw] = await Promise.all([
      git(rootDir, ['rev-parse', '--abbrev-ref', 'HEAD']),
      git(rootDir, ['rev-parse', 'HEAD']),
      git(rootDir, ['rev-parse', '--short', 'HEAD']),
      git(rootDir, ['status', '--short', '--branch']),
      git(rootDir, ['log', '-n', '10', '--format=%h\t%cI\t%s']),
    ]);
    const statusLines = statusRaw
      .split(/\r?\n/)
      .map((l) => redactCwe532Secrets(l.trimEnd()))
      .filter(Boolean);
    const dirtyFilesCount = statusLines.filter((l) => !l.startsWith('##')).length;
    const recentCommits = logRaw
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        const [sha = '', date = '', ...rest] = line.split('\t');
        return { sha, date, subject: redactCwe532Secrets(rest.join('\t')) };
      });
    return {
      available: true,
      branch: branchRaw.trim() || 'HEAD',
      head: headRaw.trim(),
      shortHead: shortHeadRaw.trim(),
      dirtyFilesCount,
      statusLines,
      recentCommits,
    };
  } catch {
    return { available: false, branch: 'unknown', head: '', shortHead: '', dirtyFilesCount: 0, statusLines: [], recentCommits: [] };
  }
}

function defaultColabExtraLogs(): string[] {
  if (process.platform === 'win32') return [];
  return ['/content/pipeline.log', '/content/ollama.log'].filter((p) => existsSync(p));
}

function pruneOldBundles(outputDir: string, keepCount: number): void {
  const bundles = listSessionBundles(outputDir);
  for (const old of bundles.slice(keepCount)) {
    try {
      rmSync(old.filePath, { force: true });
    } catch {
      // Best-effort cleanup
    }
  }
}

/** Creates a sanitized `.tar.gz` session bundle on disk and returns its path, checksum, and manifest. */
export async function exportSessionBundle(opts: ExportSessionBundleOptions = {}): Promise<SessionBundleResult> {
  const rootDir = opts.rootDir ?? process.cwd();
  const dbDir = opts.dbDir ?? getDbDir();
  const logsDir = opts.logsDir ?? path.join(rootDir, 'logs');
  const outputDir = opts.outputDir ?? resolveSessionExportDir();
  const extraLogFiles = opts.extraLogFiles ?? defaultColabExtraLogs();
  const nowMs = (opts.now ?? Date.now)();
  const mtimeSec = Math.floor(nowMs / 1000);
  const git = opts.git ?? defaultGitRunner;
  const bundleId = makeBundleId(nowMs, opts.label);
  const fileName = `${bundleId}.tar.gz`;

  mkdirSync(outputDir, { recursive: true });
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'agent-pipline-session-export-'));

  try {
    const [dbRes, gitState] = await Promise.all([
      snapshotDatabases(dbDir, tmpDir, mtimeSec),
      collectGitState(rootDir, git),
    ]);
    const logRes = collectRecentLogs(
      logsDir,
      extraLogFiles,
      opts.maxLogFiles ?? MAX_LOG_FILES,
      opts.maxLogBytes ?? MAX_LOG_BYTES_PER_FILE,
      mtimeSec
    );

    const manifest: SessionBundleManifest = {
      version: 1,
      bundleId,
      createdAt: new Date(nowMs).toISOString(),
      ...(opts.label && { label: opts.label }),
      platform: `${process.platform}/${process.arch}`,
      nodeVersion: process.version,
      sanitized: true,
      excludedPatterns: EXCLUDED_SECRET_PATTERNS,
      git: gitState,
      databases: dbRes.entries,
      logs: logRes.entries,
    };

    const manifestBuf = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    const gitStateBuf = Buffer.from(`${JSON.stringify(gitState, null, 2)}\n`, 'utf8');
    const archiveEntries: TarEntry[] = [
      { name: 'manifest.json', data: manifestBuf, mtimeSec },
      { name: 'git-state.json', data: gitStateBuf, mtimeSec },
      ...dbRes.tarEntries,
      ...logRes.tarEntries,
    ];

    const tarGz = buildTarGzBuffer(archiveEntries);
    const filePath = path.join(outputDir, fileName);
    writeFileSync(filePath, tarGz);

    if (opts.keepCount && opts.keepCount > 0) {
      pruneOldBundles(outputDir, opts.keepCount);
    }

    return {
      bundleId,
      fileName,
      filePath,
      bytes: tarGz.length,
      sha256: sha256Hex(tarGz),
      manifest,
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** Lists previously exported `.tar.gz` session bundles in `outputDir`, newest first. */
export function listSessionBundles(outputDir = resolveSessionExportDir()): SessionBundleSummary[] {
  if (!existsSync(outputDir)) return [];
  const results: SessionBundleSummary[] = [];
  for (const fileName of readdirSync(outputDir)) {
    if (!BUNDLE_FILE_RE.test(fileName)) continue;
    const filePath = path.join(outputDir, fileName);
    try {
      const st = statSync(filePath);
      if (!st.isFile()) continue;
      results.push({
        bundleId: fileName.replace(/\.tar\.gz$/, ''),
        fileName,
        filePath,
        bytes: st.size,
        createdAt: st.mtime.toISOString(),
      });
    } catch {
      // Skip unreadable file
    }
  }
  return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** Resolves a validated bundle ID or filename inside `outputDir` without allowing path traversal. */
export function resolveSessionBundleFile(idOrFile: string, outputDir = resolveSessionExportDir()): string | undefined {
  const fileName = idOrFile.endsWith('.tar.gz') ? idOrFile : `${idOrFile}.tar.gz`;
  if (!BUNDLE_FILE_RE.test(fileName)) return undefined;
  const fullPath = path.resolve(outputDir, fileName);
  if (!fullPath.startsWith(path.resolve(outputDir) + path.sep)) return undefined;
  return existsSync(fullPath) ? fullPath : undefined;
}

export interface BundleVerificationIssue {
  code:
    | 'MISSING_MANIFEST'
    | 'INVALID_MANIFEST'
    | 'FORBIDDEN_SECRET_FILE'
    | 'FORBIDDEN_ENTRY_TYPE'
    | 'PATH_TRAVERSAL'
    | 'MISSING_ENTRY'
    | 'CHECKSUM_MISMATCH'
    | 'SQLITE_INTEGRITY_FAILED';
  target: string;
  detail: string;
}

export interface BundleVerificationResult {
  ok: boolean;
  filePath: string;
  bundleId?: string;
  archiveSha256: string;
  entryCount: number;
  checkedDatabases: number;
  checkedLogs: number;
  issues: BundleVerificationIssue[];
}

interface ParsedTarEntry {
  name: string;
  typeflag: string;
  data: Buffer;
}

function parseTarBuffer(tar: Buffer): Map<string, ParsedTarEntry> {
  const entries = new Map<string, ParsedTarEntry>();
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;

    const rawName = header.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const rawPrefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    const fullName = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    const typeflag = header.subarray(156, 157).toString('utf8').replace(/\0/g, '');
    const sizeOctal = header.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim();
    const size = parseInt(sizeOctal || '0', 8);
    if (!Number.isFinite(size) || size < 0) break;

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) break;
    if (fullName) {
      entries.set(fullName, {
        name: fullName,
        typeflag,
        data: Buffer.from(tar.subarray(dataStart, dataEnd)),
      });
    }
    const padded = Math.ceil(size / 512) * 512;
    offset = dataStart + padded;
  }
  return entries;
}

function hasPathTraversal(entryPath: string): boolean {
  if (entryPath.includes('\\') || entryPath.startsWith('/')) return true;
  const segments = entryPath.split('/');
  return segments.some((s) => s === '..');
}

function isAllowedTarTypeflag(typeflag: string): boolean {
  // '' or '0' = regular file, '5' = directory. Reject symlinks ('2'), hardlinks ('1'), devices ('3','4'), FIFOs ('6').
  return typeflag === '' || typeflag === '0' || typeflag === '5';
}

function isForbiddenBundlePath(entryPath: string): boolean {
  const norm = entryPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const base = path.posix.basename(norm);
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (base === 'api-token' || base === 'assistant.mcp.json') return true;
  if (/\.(key|pem)$/i.test(base)) return true;
  if (/-(wal|shm)$/i.test(base)) return true;
  return false;
}

/**
 * Verifies a `.tar.gz` session bundle:
 *  1. Confirms `manifest.json` exists and parses cleanly
 *  2. Rejects any archived file matching `EXCLUDED_SECRET_PATTERNS`
 *  3. Verifies SHA-256 checksums for every DB and log listed in `manifest.json`
 *  4. Runs SQLite `PRAGMA integrity_check` on every bundled database in a temp dir
 */
export function verifySessionBundle(bundlePath: string): BundleVerificationResult {
  const archiveBuf = readFileSync(bundlePath);
  const archiveSha256 = sha256Hex(archiveBuf);
  const tarBuf = gunzipSync(archiveBuf);
  const entries = parseTarBuffer(tarBuf);
  const issues: BundleVerificationIssue[] = [];

  for (const [name, entry] of entries.entries()) {
    if (hasPathTraversal(name)) {
      issues.push({
        code: 'PATH_TRAVERSAL',
        target: name,
        detail: `Archive entry uses disallowed path traversal or absolute path: ${name}`,
      });
    }
    if (!isAllowedTarTypeflag(entry.typeflag)) {
      issues.push({
        code: 'FORBIDDEN_ENTRY_TYPE',
        target: name,
        detail: `Archive entry has disallowed tar typeflag "${entry.typeflag}" (symlinks/hardlinks/devices are rejected)`,
      });
    }
    if (isForbiddenBundlePath(name)) {
      issues.push({
        code: 'FORBIDDEN_SECRET_FILE',
        target: name,
        detail: `Archive contains forbidden secret/WAL file: ${name}`,
      });
    }
  }

  const manifestEntry = entries.get('manifest.json');
  const manifestBuf = manifestEntry?.data;
  if (!manifestBuf) {
    issues.push({
      code: 'MISSING_MANIFEST',
      target: 'manifest.json',
      detail: 'Archive does not contain manifest.json',
    });
    return {
      ok: false,
      filePath: bundlePath,
      archiveSha256,
      entryCount: entries.size,
      checkedDatabases: 0,
      checkedLogs: 0,
      issues,
    };
  }

  let manifest: SessionBundleManifest;
  try {
    manifest = JSON.parse(manifestBuf.toString('utf8')) as SessionBundleManifest;
    if (manifest.version !== 1 || !Array.isArray(manifest.databases) || !Array.isArray(manifest.logs)) {
      throw new Error('Unsupported manifest schema');
    }
  } catch (err) {
    issues.push({
      code: 'INVALID_MANIFEST',
      target: 'manifest.json',
      detail: err instanceof Error ? err.message : String(err),
    });
    return {
      ok: false,
      filePath: bundlePath,
      archiveSha256,
      entryCount: entries.size,
      checkedDatabases: 0,
      checkedLogs: 0,
      issues,
    };
  }

  let checkedDatabases = 0;
  let checkedLogs = 0;
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'agent-pipline-bundle-verify-'));
  try {
    for (const dbEntry of manifest.databases) {
      const data = entries.get(dbEntry.archivePath)?.data;
      if (!data) {
        issues.push({
          code: 'MISSING_ENTRY',
          target: dbEntry.archivePath,
          detail: `Database listed in manifest is missing from archive`,
        });
        continue;
      }
      checkedDatabases++;
      const actualSha = sha256Hex(data);
      if (actualSha !== dbEntry.sha256) {
        issues.push({
          code: 'CHECKSUM_MISMATCH',
          target: dbEntry.archivePath,
          detail: `SHA-256 mismatch (expected ${dbEntry.sha256}, got ${actualSha})`,
        });
        continue;
      }
      const extracted = path.join(tmpDir, path.basename(dbEntry.name));
      writeFileSync(extracted, data);
      try {
        const db = new Database(extracted, { readonly: true, fileMustExist: true });
        try {
          const res = db.pragma('integrity_check') as Array<{ integrity_check?: string }>;
          const verdict = res[0]?.integrity_check ?? 'unknown';
          if (verdict !== 'ok') {
            issues.push({
              code: 'SQLITE_INTEGRITY_FAILED',
              target: dbEntry.archivePath,
              detail: `PRAGMA integrity_check returned "${verdict}"`,
            });
          }
        } finally {
          db.close();
        }
      } catch (err) {
        issues.push({
          code: 'SQLITE_INTEGRITY_FAILED',
          target: dbEntry.archivePath,
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }

    for (const logEntry of manifest.logs) {
      const data = entries.get(logEntry.archivePath)?.data;
      if (!data) {
        issues.push({
          code: 'MISSING_ENTRY',
          target: logEntry.archivePath,
          detail: `Log listed in manifest is missing from archive`,
        });
        continue;
      }
      checkedLogs++;
      const actualSha = sha256Hex(data);
      if (actualSha !== logEntry.sha256) {
        issues.push({
          code: 'CHECKSUM_MISMATCH',
          target: logEntry.archivePath,
          detail: `SHA-256 mismatch (expected ${logEntry.sha256}, got ${actualSha})`,
        });
      }
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  return {
    ok: issues.length === 0,
    filePath: bundlePath,
    bundleId: manifest.bundleId,
    archiveSha256,
    entryCount: entries.size,
    checkedDatabases,
    checkedLogs,
    issues,
  };
}
