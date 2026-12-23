import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cmdDoctor } from '../src/cli/commands/lifecycle.js';
import type { CliContext } from '../src/cli/contracts.js';
import {
  runCanaryVerification,
  verifyBundleChecksum,
  verifyHealthEndpoint,
} from '../src/core/deploy/canary_verify.js';
import {
  evaluatePostgresMigrationGate,
  inspectSqliteStorageDirectory,
} from '../src/core/utils/storage_gate.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'sentinel-canary-'));
  tempDirs.push(dir);
  return dir;
}

function makeDoctorCtx(args: string[], dbDir: string): CliContext {
  return {
    args,
    flags: { local: true, json: true, url: undefined, tokenFile: undefined },
    io: {
      env: { ...process.env, PIPELINE_DB_DIR: dbDir },
      stdout: () => undefined,
      stderr: () => undefined,
    },
    signal: new AbortController().signal,
  } as unknown as CliContext;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('verifyBundleChecksum', () => {
  it('validates raw SHA-256 and .sha256 sidecar files and rejects mismatches or invalid values', () => {
    const dir = makeTempDir();
    const archive = path.join(dir, 'bundle.tar.gz');
    const payload = Buffer.from('sentinel-release-bundle-bytes');
    writeFileSync(archive, payload);
    const sha = createHash('sha256').update(payload).digest('hex');
    const shaFile = path.join(dir, 'bundle.tar.gz.sha256');
    writeFileSync(shaFile, `${sha}  bundle.tar.gz\n`, 'utf8');

    expect(verifyBundleChecksum(archive, sha).ok).toBe(true);
    expect(verifyBundleChecksum(archive, shaFile).ok).toBe(true);
    expect(verifyBundleChecksum(archive, '0'.repeat(64)).ok).toBe(false);
    expect(verifyBundleChecksum(archive, 'not-a-sha').ok).toBe(false);
    expect(verifyBundleChecksum(path.join(dir, 'missing.tar.gz'), sha).ok).toBe(false);
  });
});

describe('verifyHealthEndpoint & runCanaryVerification', () => {
  it('accepts HTTP 200 ok:true and fails otherwise', async () => {
    const okFetch = (async () =>
      new Response(JSON.stringify({ ok: true, running: 0 }), { status: 200 })) as unknown as typeof fetch;
    const badStatusFetch = (async () =>
      new Response(JSON.stringify({ ok: true }), { status: 503 })) as unknown as typeof fetch;
    const badBodyFetch = (async () =>
      new Response(JSON.stringify({ ok: false }), { status: 200 })) as unknown as typeof fetch;

    expect((await verifyHealthEndpoint('http://127.0.0.1:8787', { fetchImpl: okFetch })).ok).toBe(true);
    expect((await verifyHealthEndpoint('http://127.0.0.1:8787', { fetchImpl: badStatusFetch })).ok).toBe(false);
    expect((await verifyHealthEndpoint('http://127.0.0.1:8787', { fetchImpl: badBodyFetch })).ok).toBe(false);
  });

  it('passes full canary verification and recommends rollback on checksum or doctor failure', async () => {
    const dir = makeTempDir();
    const archive = path.join(dir, 'release.tar.gz');
    writeFileSync(archive, 'ok-bundle');
    const sha = createHash('sha256').update('ok-bundle').digest('hex');
    const okFetch = (async () =>
      new Response(JSON.stringify({ ok: true }), { status: 200 })) as unknown as typeof fetch;

    const pass = await runCanaryVerification({
      bundlePath: archive,
      sha256: sha,
      healthUrl: 'http://127.0.0.1:8787',
      dbDir: dir,
      fetchImpl: okFetch,
      doctorRunner: async () => ({ ok: true, detail: 'healthy' }),
    });
    expect(pass.ok).toBe(true);
    expect(pass.rollbackRecommended).toBe(false);
    expect(pass.storageVerdict.decision).toBe('keep_sqlite');

    const badSha = await runCanaryVerification({
      bundlePath: archive,
      sha256: 'f'.repeat(64),
      healthUrl: 'http://127.0.0.1:8787',
      dbDir: dir,
      fetchImpl: okFetch,
      doctorRunner: async () => ({ ok: true, detail: 'healthy' }),
    });
    expect(badSha.ok).toBe(false);
    expect(badSha.rollbackRecommended).toBe(true);

    const badDoctor = await runCanaryVerification({
      bundlePath: archive,
      sha256: sha,
      healthUrl: 'http://127.0.0.1:8787',
      dbDir: dir,
      fetchImpl: okFetch,
      doctorRunner: async () => ({ ok: false, detail: 'integrity check failed' }),
    });
    expect(badDoctor.ok).toBe(false);
    expect(badDoctor.rollbackRecommended).toBe(true);
  });
});

describe('PostgreSQL migration deferral gate', () => {
  it('keeps SQLite by default and ignores transient contention spikes', () => {
    const base = {
      nodeCount: 1,
      busyEventsPerMinute: 0,
      writeP95Ms: 12,
      maxWalSizeMb: 4,
      sustainedMinutes: 0,
      dbCount: 5,
      totalSizeMb: 10,
      walFiles: [],
    };
    expect(evaluatePostgresMigrationGate(base).decision).toBe('keep_sqlite');
    expect(
      evaluatePostgresMigrationGate({ ...base, busyEventsPerMinute: 50, writeP95Ms: 400, maxWalSizeMb: 128, sustainedMinutes: 5 }).decision
    ).toBe('keep_sqlite');
  });

  it('triggers scope_postgres_migration for multi-node writes or sustained contention/latency/WAL growth', () => {
    const multiNode = evaluatePostgresMigrationGate({
      nodeCount: 2,
      busyEventsPerMinute: 0,
      writeP95Ms: 10,
      maxWalSizeMb: 1,
      sustainedMinutes: 0,
      dbCount: 3,
      totalSizeMb: 2,
      walFiles: [],
    });
    expect(multiNode.decision).toBe('scope_postgres_migration');
    expect(multiNode.triggeredGates).toContain('multi_node_writes');

    const sustained = evaluatePostgresMigrationGate({
      nodeCount: 1,
      busyEventsPerMinute: 25,
      writeP95Ms: 300,
      maxWalSizeMb: 90,
      sustainedMinutes: 20,
      dbCount: 3,
      totalSizeMb: 100,
      walFiles: [{ name: 'board.db-wal', walSizeMb: 90 }],
    });
    expect(sustained.decision).toBe('scope_postgres_migration');
    expect(sustained.triggeredGates).toEqual([
      'sustained_busy_contention',
      'sustained_write_latency',
      'sustained_wal_growth',
    ]);
  });

  it('inspects a SQLite directory read-only and returns keep_sqlite for healthy files', () => {
    const dir = makeTempDir();
    writeFileSync(path.join(dir, 'events.db'), Buffer.alloc(4096));
    writeFileSync(path.join(dir, 'events.db-wal'), Buffer.alloc(2048));
    const verdict = inspectSqliteStorageDirectory(dir);
    expect(verdict.engine).toBe('sqlite-wal');
    expect(verdict.decision).toBe('keep_sqlite');
    expect(verdict.snapshot.dbCount).toBe(1);
    expect(verdict.snapshot.walFiles[0]?.name).toBe('events.db-wal');
  });
});

describe('cmdDoctor --deep extensions', () => {
  it('adds sqlite_wal_health and validates optional --bundle/--sha256', async () => {
    const dir = makeTempDir();
    const archive = path.join(dir, 'app.tar.gz');
    writeFileSync(archive, 'bundle-contents');
    const sha = createHash('sha256').update('bundle-contents').digest('hex');

    const passRes = await cmdDoctor(makeDoctorCtx(['--deep', '--local', '--bundle', archive, '--sha256', sha], dir));
    const passChecks = (passRes.data as { checks: Array<{ id: string; ok: boolean; severity: string }> }).checks;
    expect(passChecks.find((c) => c.id === 'sqlite_wal_health')?.ok).toBe(true);
    expect(passChecks.find((c) => c.id === 'bundle_checksum')?.ok).toBe(true);

    const failRes = await cmdDoctor(makeDoctorCtx(['--deep', '--local', '--bundle', archive, '--sha256', 'a'.repeat(64)], dir));
    const failChecks = (failRes.data as { checks: Array<{ id: string; ok: boolean; severity: string }> }).checks;
    expect(failChecks.find((c) => c.id === 'bundle_checksum')).toMatchObject({ ok: false, severity: 'fail' });
    expect(failRes.exitCode).toBeGreaterThan(0);
  });
});
