import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import type { AddressInfo } from 'node:net';
import { setWorkspaceRoot } from '../src/core/index.js';
import { createInitiativeService } from './support/apps.js';
import { KnowledgeService } from '../src/core/server/knowledge_service.js';
import { createServer } from '../src/core/server/index.js';
import { scanDirectoryForSecrets } from '../src/core/tools/secret_scan.js';

const H = { 'content-type': 'application/json', 'x-pipeline-client': 'ui' };

// Built at runtime so this file itself never contains something that looks like a real key
const FAKE_KEY = ['sk', 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4'].join('-');

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-cap-'));
  setWorkspaceRoot(dir);
});
afterEach(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

describe('secret scanner', () => {
  it('finds hardcoded credentials by file and line without ever returning the secret', async () => {
    await fs.mkdir(path.join(dir, 'src'), { recursive: true });
    await fs.writeFile(path.join(dir, 'src/config.ts'), `const a = 1;\nconst key = "${FAKE_KEY}";\n`);
    await fs.writeFile(path.join(dir, 'src/id_rsa'), '-----BEGIN RSA PRIVATE KEY-----\nabc\n');
    await fs.writeFile(path.join(dir, 'src/clean.ts'), 'export const ok = true;\n');

    const scan = await scanDirectoryForSecrets(dir);

    expect(scan.findings).toEqual(
      expect.arrayContaining([
        { file: 'src/config.ts', line: 2, kind: 'api-key (sk-)' },
        { file: 'src/id_rsa', line: 1, kind: 'private-key' },
      ])
    );
    expect(scan.findings).toHaveLength(2);
    expect(JSON.stringify(scan)).not.toContain(FAKE_KEY);
  });

  it('skips dependency folders, .env files (the sanctioned store) and binaries', async () => {
    await fs.mkdir(path.join(dir, 'node_modules/pkg'), { recursive: true });
    await fs.writeFile(path.join(dir, 'node_modules/pkg/index.js'), `x = "${FAKE_KEY}"`);
    await fs.writeFile(path.join(dir, '.env'), `KEY=${FAKE_KEY}`);
    await fs.writeFile(path.join(dir, '.env.local'), `KEY=${FAKE_KEY}`);
    await fs.writeFile(path.join(dir, 'logo.png'), FAKE_KEY);

    const scan = await scanDirectoryForSecrets(dir);
    expect(scan.findings).toEqual([]);
    expect(scan.scannedFiles).toBe(0);
  });

  it('stops at the file cap and says so', async () => {
    for (let i = 0; i < 5; i++) await fs.writeFile(path.join(dir, `f${i}.txt`), 'x');
    const scan = await scanDirectoryForSecrets(dir, { maxFiles: 3 });
    expect(scan.truncated).toBe(true);
    expect(scan.scannedFiles).toBe(3);
  });
});

describe('HTTP: knowledge routes', () => {
  let base: string;
  let server: ReturnType<typeof createServer>;
  const remembered: any[] = [];

  const fakeMnemory: any = {
    checkServerConnection: async () => ({ isConnected: false, endpoint: 'local-fallback', latencyMs: 1 }),
    listMemories: async () => [...remembered],
    recall: async (q: any) => ({ query: q.query, totalFound: remembered.length, memories: [...remembered], latencyMs: 2 }),
    remember: async (input: any) => {
      const entry = { id: `m${remembered.length + 1}`, ...input };
      remembered.push(entry);
      return entry;
    },
    healthCheck: async () => ({ ok: true }),
  };

  beforeEach(async () => {
    remembered.length = 0;
    server = createServer(createInitiativeService({ runAgent: async () => 'x' }), {
      knowledge: new KnowledgeService({ mnemory: fakeMnemory }),
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterEach(() => new Promise<void>((r) => server.close(() => r())));

  const post = (p: string, body: unknown) => fetch(`${base}${p}`, { method: 'POST', headers: H, body: JSON.stringify(body) });

  it('serves the same Graphify code graph the agents query, not a browser fallback', async () => {
    const stats = await (await fetch(`${base}/api/graphify/stats`, { headers: H })).json();
    expect(stats.nodeCount ?? stats.totalNodes ?? stats.nodes).toBeGreaterThan(0);

    const q = await post('/api/graphify/query', { query: 'orchestrator', limit: 5 });
    expect(q.status).toBe(200);
    expect((await post('/api/graphify/query', {})).status).toBe(400);
  });

  it('stores and recalls memories through the server, so the UI shows what agents store', async () => {
    const stored = await (await post('/api/mnemory/remember', { content: 'Prefer Zod at boundaries', category: 'codebase_convention' })).json();
    expect(stored.entry.content).toBe('Prefer Zod at boundaries');
    expect(stored.memories).toHaveLength(1);

    const status = await (await fetch(`${base}/api/mnemory/status`, { headers: H })).json();
    expect(status.connection.endpoint).toBe('local-fallback');
    expect(status.memories).toHaveLength(1);

    const recalled = await (await post('/api/mnemory/recall', { query: 'zod' })).json();
    expect(recalled.totalFound).toBe(1);
    expect((await post('/api/mnemory/remember', { content: '' })).status).toBe(400);
  });

  it('protects the new routes with the same origin and header checks', async () => {
    for (const p of ['/api/graphify/stats', '/api/mnemory/status']) {
      expect((await fetch(`${base}${p}`)).status).toBe(403);
      expect((await fetch(`${base}${p}`, { headers: { ...H, origin: 'https://evil.example' } })).status).toBe(403);
    }
  });
});
