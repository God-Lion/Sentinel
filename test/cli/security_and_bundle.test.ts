import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyRuntimeOverrides,
  writeRuntimeOverrides,
} from '../../src/core/config/runtime_overrides.js';
import {
  exportSessionBundle,
  verifySessionBundle,
  type BundleVerificationResult,
} from '../../src/core/utils/session_export.js';
import { runCli } from '../../src/cli/index.js';
import { EXIT_CODE, type CliEnvelope, type CliIO } from '../../src/cli/contracts.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'agentp-slicec-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch {
      // Windows antivirus / SQLite handle release race on temp dir cleanup
    }
  }
});

describe('Slice C: Security, Runtime Overrides, Log Sanitization & Bundle Verification', () => {
  it('runtime_overrides applies defaults & enforced values without touching .env', () => {
    const dir = makeTempDir();
    const env: NodeJS.ProcessEnv = {
      PIPELINE_DB_DIR: dir,
      EXISTING_KEY: 'from-env',
      PIPELINE_AUTO_HEAL: '1',
    };

    writeRuntimeOverrides(
      {
        defaults: { EXISTING_KEY: 'should-not-override', NEW_DEFAULT: 'abc' },
        enforced: { PIPELINE_AUTO_HEAL: '0' },
      },
      env
    );

    const applied = applyRuntimeOverrides(env);
    expect(applied.loaded).toBe(true);
    expect(env.EXISTING_KEY).toBe('from-env');
    expect(env.NEW_DEFAULT).toBe('abc');
    expect(env.PIPELINE_AUTO_HEAL).toBe('0');
  });

  it('agentp logs sanitize redacts API keys, GitHub tokens, and Bearer secrets', async () => {
    const dir = makeTempDir();
    const logPath = join(dir, 'raw.log');
    writeFileSync(
      logPath,
      [
        'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.secretpayload.signature123456',
        'ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD',
        'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890',
      ].join('\n'),
      'utf8'
    );

    let out = '';
    const io: CliIO = {
      stdout: { write: (c: string) => { out += c; return true; }, isTTY: false },
      stderr: { write: () => true, isTTY: false },
      env: { ...process.env, PIPELINE_DB_DIR: dir },
      cwd: dir,
    };

    const code = await runCli(['logs', 'sanitize', logPath], io);
    expect(code).toBe(EXIT_CODE.OK);
    expect(out).not.toContain('secretpayload');
    expect(out).not.toContain('ghp_1234567890abcdefghijklmnopqrstuvwxyzABCD');
    expect(out).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz1234567890');
  });

  it('agentp auth status --json never leaks raw API token values', async () => {
    const dir = makeTempDir();
    const secretToken = 'super-secret-token-value-1234567890abcdef';
    const tokenFile = join(dir, 'api-token');
    writeFileSync(tokenFile, `${secretToken}\n`, 'utf8');

    let out = '';
    const io: CliIO = {
      stdout: { write: (c: string) => { out += c; return true; }, isTTY: false },
      stderr: { write: () => true, isTTY: false },
      env: { PIPELINE_DB_DIR: dir, PIPELINE_API_AUTH: 'on' },
      cwd: dir,
    };

    const code = await runCli(['auth', 'status', '--token-file', tokenFile, '--json'], io);
    expect(code).toBe(EXIT_CODE.OK);
    expect(out).not.toContain(secretToken);
    const envl = JSON.parse(out) as CliEnvelope<{ apiToken: { valid: boolean; tokenLength: number; source: string } }>;
    expect(envl.ok).toBe(true);
    expect(envl.data?.apiToken.valid).toBe(true);
    expect(envl.data?.apiToken.source).toBe('token-file');
    expect(envl.data?.apiToken.tokenLength).toBe(secretToken.length);
  });

  it('bundle verify passes on a clean exportSessionBundle and fails (exit 5) on tampered archive', async () => {
    const dir = makeTempDir();
    const dbDir = join(dir, 'db');
    const outDir = join(dir, 'exports');
    const logsDir = join(dir, 'logs');
    const boardDb = join(dbDir, 'board.db');

    // Create a valid SQLite DB
    mkdirSync(dbDir, { recursive: true });
    const db = new Database(boardDb);
    try {
      db.exec("CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT); INSERT INTO tasks VALUES ('t1', 'ok');");
    } finally {
      db.close();
    }

    const exported = await exportSessionBundle({
      dbDir,
      logsDir,
      outputDir: outDir,
      extraLogFiles: [],
      rootDir: dir,
      label: 'verify-test',
    });

    const verified = verifySessionBundle(exported.filePath);
    expect(verified.ok).toBe(true);
    expect(verified.checkedDatabases).toBe(1);
    expect(verified.issues).toHaveLength(0);

    // Run via CLI
    let out = '';
    const io: CliIO = {
      stdout: { write: (c: string) => { out += c; return true; }, isTTY: false },
      stderr: { write: () => true, isTTY: false },
      env: { ...process.env, PIPELINE_DB_DIR: dbDir },
      cwd: dir,
    };
    const okCode = await runCli(['bundle', 'verify', exported.filePath, '--json'], io);
    expect(okCode).toBe(EXIT_CODE.OK);
    const okEnv = JSON.parse(out) as CliEnvelope<BundleVerificationResult>;
    expect(okEnv.data?.ok).toBe(true);

    // Tamper with a byte inside the bundled board.db in the tar archive
    const rawTar = gunzipSync(readFileSync(exported.filePath));
    const idx = rawTar.indexOf(Buffer.from('SQLite format 3'));
    expect(idx).toBeGreaterThan(-1);
    rawTar[idx + 20] = (rawTar[idx + 20]! ^ 0xff) & 0xff;
    const tamperedPath = join(outDir, 'tampered.tar.gz');
    writeFileSync(tamperedPath, gzipSync(rawTar));

    out = '';
    const failCode = await runCli(['bundle', 'verify', tamperedPath, '--json'], io);
    expect(failCode).toBe(EXIT_CODE.GATE_OR_ROLLBACK);
    const failEnv = JSON.parse(out) as CliEnvelope<BundleVerificationResult>;
    expect(failEnv.ok).toBe(false);
    expect(failEnv.data?.issues.some((i) => i.code === 'CHECKSUM_MISMATCH')).toBe(true);
  });
});
