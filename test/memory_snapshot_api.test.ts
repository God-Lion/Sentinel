import { describe, expect, it } from 'vitest';
import type * as http from 'node:http';
import { MnemoryClient } from '../src/core/memory/mnemory/client.js';
import {
  MemorySnapshotService,
  type MemoryImportPreview,
  type MemoryImportResult,
  type MemorySnapshotEnvelope,
} from '../src/core/server/memory_snapshot_service.js';
import { createMemorySnapshotRoutes } from '../src/core/server/api/memory_snapshot.js';
import type { ApiContext, ApiDeps } from '../src/core/server/api/types.js';

function createFakeApiContext(method: string, pathnameAndQuery: string, body?: unknown, headersIn: Record<string, string> = {}) {
  let status = 0;
  let headers: Record<string, string> = {};
  let rawBytes = Buffer.alloc(0);
  let jsonBody: unknown;

  const res = {
    writeHead(code: number, hdrs: Record<string, string> = {}) {
      status = code;
      headers = Object.fromEntries(Object.entries(hdrs).map(([k, v]) => [k.toLowerCase(), v]));
    },
    end(chunk?: string | Buffer) {
      if (chunk) rawBytes = Buffer.concat([rawBytes, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    },
  } as unknown as http.ServerResponse;

  const url = new URL(pathnameAndQuery, 'http://127.0.0.1:8787');
  const rawPayload = Buffer.from(JSON.stringify(body ?? {}), 'utf8');
  const rq: ApiContext = {
    req: { method, headers: headersIn } as unknown as http.IncomingMessage,
    res,
    url,
    route: `${method} ${url.pathname}`,
    pick: () => {
      throw new Error('not used');
    },
    sendJson: (_res, code, payload) => {
      status = code;
      jsonBody = payload;
      rawBytes = Buffer.from(JSON.stringify(payload));
    },
    sendJsonUnredacted: (_res, code, payload) => {
      status = code;
      jsonBody = payload;
      rawBytes = Buffer.from(JSON.stringify(payload));
    },
    readJson: async () => body ?? {},
    readJsonWithRaw: async () => ({ raw: rawPayload, json: body ?? {} }),
    isChannelWebhook: false,
  };

  return {
    rq,
    result: () => ({ status, headers, rawBytes, jsonBody }),
  };
}

describe('MemorySnapshotService & /api/memory/* routes', () => {
  it('exports and re-imports an empty snapshot cleanly without treating it as corrupt', async () => {
    const mnemory = new MnemoryClient({ baseUrl: 'http://127.0.0.1:1' });
    const backups: string[] = [];
    const service = new MemorySnapshotService({
      mnemory,
      createPreImportBackup: async (label) => {
        backups.push(label);
        return 'snap-empty-1';
      },
    });
    const routes = createMemorySnapshotRoutes(service);
    const deps = {} as ApiDeps;

    // Export empty store
    const exportCtx = createFakeApiContext('GET', '/api/memory/export?format=download', undefined, {
      'x-pipeline-app': 'godlion',
    });
    await routes(exportCtx.rq, deps);
    expect(exportCtx.result().status).toBe(200);
    expect(exportCtx.result().headers['content-disposition']).toMatch(/attachment; filename="memories-.*\.json"/);
    const exported = JSON.parse(exportCtx.result().rawBytes.toString('utf8')) as MemorySnapshotEnvelope;
    expect(exported.schemaVersion).toBe(1);
    expect(exported.counts).toEqual({ memories: 0, artifacts: 0 });
    expect(exported.scope.profile).toBe('godlion');

    // Preview empty snapshot
    const previewCtx = createFakeApiContext('POST', '/api/memory/import/preview', { snapshot: exported }, {
      'x-pipeline-app': 'godlion',
    });
    await routes(previewCtx.rq, deps);
    expect(previewCtx.result().status).toBe(200);
    const preview = previewCtx.result().jsonBody as MemoryImportPreview;
    expect(preview.valid).toBe(true);
    expect(preview.isEmpty).toBe(true);
    expect(preview.warnings.some((w) => w.includes('Valid empty snapshot'))).toBe(true);

    // Commit merge on empty snapshot -> clean no-op
    const commitCtx = createFakeApiContext('POST', '/api/memory/import', {
      dryRunToken: preview.dryRunToken,
      mode: 'merge',
    });
    await routes(commitCtx.rq, deps);
    expect(commitCtx.result().status).toBe(200);
    const committed = commitCtx.result().jsonBody as MemoryImportResult;
    expect(committed.importedMemories).toBe(0);
    expect(committed.backupId).toBe('snap-empty-1');
    expect(backups).toEqual(['pre-memory-import-merge']);
  });

  it('supports idempotent merge and guarded replace with pre-import backup', async () => {
    const sourceClient = new MnemoryClient({ baseUrl: 'http://127.0.0.1:1' });
    await sourceClient.remember({ content: 'Always verify SHA-256 on snapshots.', category: 'security_policy', agentId: 'ciso' });
    await sourceClient.remember({ content: 'Keep API handlers thin and typed.', category: 'architectural_decision', agentId: 'architect' });
    const sourceService = new MemorySnapshotService({ mnemory: sourceClient });
    const snapshot = await sourceService.exportSnapshot({ profile: 'godlion' });

    const targetClient = new MnemoryClient({ baseUrl: 'http://127.0.0.1:1' });
    await targetClient.remember({ content: 'Existing local fact to keep in merge.', category: 'general', agentId: 'studio' });

    const backupLabels: string[] = [];
    const targetService = new MemorySnapshotService({
      mnemory: targetClient,
      createPreImportBackup: async (label) => {
        backupLabels.push(label);
        return `backup-${backupLabels.length}`;
      },
    });
    const routes = createMemorySnapshotRoutes(targetService);
    const deps = {} as ApiDeps;

    // 1. Merge into non-empty target (also warns on profile mismatch)
    const p1 = createFakeApiContext('POST', '/api/memory/import/preview', { snapshot }, { 'x-pipeline-app': 'assistant' });
    await routes(p1.rq, deps);
    const preview1 = p1.result().jsonBody as MemoryImportPreview;
    expect(preview1.counts.newMemories).toBe(2);
    expect(preview1.warnings.some((w) => w.includes('differs from active profile'))).toBe(true);

    const c1 = createFakeApiContext('POST', '/api/memory/import', { dryRunToken: preview1.dryRunToken, mode: 'merge' });
    await routes(c1.rq, deps);
    const res1 = c1.result().jsonBody as MemoryImportResult;
    expect(res1.importedMemories).toBe(2);
    expect(res1.skippedMemories).toBe(0);
    expect((await targetClient.listMemories()).length).toBe(3);

    // 2. Re-importing same snapshot in merge mode skips all duplicates (idempotent)
    const p2 = createFakeApiContext('POST', '/api/memory/import/preview', { snapshot }, { 'x-pipeline-app': 'godlion' });
    await routes(p2.rq, deps);
    const preview2 = p2.result().jsonBody as MemoryImportPreview;
    expect(preview2.counts.duplicateMemories).toBe(2);
    expect(preview2.counts.newMemories).toBe(0);

    const c2 = createFakeApiContext('POST', '/api/memory/import', { dryRunToken: preview2.dryRunToken, mode: 'merge' });
    await routes(c2.rq, deps);
    const res2 = c2.result().jsonBody as MemoryImportResult;
    expect(res2.importedMemories).toBe(0);
    expect(res2.skippedMemories).toBe(2);

    // 3. Replace mode refuses without confirmReplace=true, succeeds with confirmReplace=true
    const p3 = createFakeApiContext('POST', '/api/memory/import/preview', { snapshot }, { 'x-pipeline-app': 'godlion' });
    await routes(p3.rq, deps);
    const preview3 = p3.result().jsonBody as MemoryImportPreview;

    const badReplace = createFakeApiContext('POST', '/api/memory/import', {
      dryRunToken: preview3.dryRunToken,
      mode: 'replace',
    });
    await expect(routes(badReplace.rq, deps)).rejects.toMatchObject({ status: 400 });

    const goodReplace = createFakeApiContext('POST', '/api/memory/import', {
      dryRunToken: preview3.dryRunToken,
      mode: 'replace',
      confirmReplace: true,
    });
    await routes(goodReplace.rq, deps);
    const res3 = goodReplace.result().jsonBody as MemoryImportResult;
    expect(res3.importedMemories).toBe(2);
    expect(res3.backupId).toBe('backup-3');
    expect((await targetClient.listMemories()).length).toBe(2);
  });

  it('rejects tampered checksums, oversized payloads, and unknown dryRunTokens', async () => {
    const mnemory = new MnemoryClient({ baseUrl: 'http://127.0.0.1:1' });
    const service = new MemorySnapshotService({
      mnemory,
      env: { PIPELINE_MEMORY_IMPORT_MAX_BYTES: '2048' },
    });

    const validSnap = await service.exportSnapshot();
    const tampered = { ...validSnap, sha256: '0'.repeat(64) };
    await expect(service.previewImport(tampered, 500)).rejects.toMatchObject({ status: 400 });
    await expect(service.previewImport(validSnap, 4096)).rejects.toMatchObject({ status: 413 });
    await expect(service.commitImport({ dryRunToken: 'missing-token', mode: 'merge' })).rejects.toMatchObject({ status: 400 });
  });
});
