import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as http from 'node:http';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import {
  registerServerRoute,
  getRegisteredRoutes,
  clearCustomRoutes,
  dispatchCustomRoute,
  type ServerRoute,
} from '../src/core/server/routes/index.js';
import { ImprovementService } from '../src/core/improvement/service.js';
import { ImprovementStore } from '../src/core/improvement/store.js';
import { createImprovementOperations } from '../src/core/improvement/operations.js';
import { validateRouteProposal } from '../src/core/improvement/routes.js';
import { validateEngineUpgradeProposal } from '../src/core/improvement/engine_upgrades.js';

describe('Server Routes & Engine Self-Upgrade Subsystem', () => {
  let tmpDir: string;

  beforeEach(() => {
    clearCustomRoutes();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'test-srv-upg-'));
  });

  afterEach(() => {
    clearCustomRoutes();
    if (fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  describe('Route Registry & Dispatcher', () => {
    it('registers and dispatches a custom server route with exact path', async () => {
      let executed = false;
      const testRoute: ServerRoute = {
        name: 'test_hello',
        method: 'GET',
        path: '/api/v2/test/hello',
        handler: async (ctx) => {
          executed = true;
          ctx.sendJson(ctx.res, 200, { message: 'hello from custom route' });
        },
      };

      registerServerRoute(testRoute);
      expect(getRegisteredRoutes().length).toBe(1);

      let sentStatus = 0;
      let sentBody: any;
      const mockRes: any = {};
      const baseCtx: any = {
        url: new URL('http://localhost/api/v2/test/hello'),
        req: { method: 'GET' },
        res: mockRes,
        services: {},
        directory: {},
        sendJson: (res: any, status: number, body: any) => {
          sentStatus = status;
          sentBody = body;
        },
        sendJsonUnredacted: (res: any, status: number, body: any) => {
          sentStatus = status;
          sentBody = body;
        },
        readJson: async () => ({}),
      };

      const handled = await dispatchCustomRoute(baseCtx.req, baseCtx.res, baseCtx);
      expect(handled).toBe(true);
      expect(executed).toBe(true);
      expect(sentStatus).toBe(200);
      expect(sentBody.message).toBe('hello from custom route');
    });

    it('extracts URL path parameters correctly', async () => {
      let receivedParams: any = {};
      const testRoute: ServerRoute = {
        name: 'test_params',
        method: 'POST',
        path: '/api/v2/items/:category/:id',
        handler: async (ctx) => {
          receivedParams = ctx.params;
          ctx.sendJson(ctx.res, 201, { ok: true, params: ctx.params });
        },
      };

      registerServerRoute(testRoute);

      const baseCtx: any = {
        url: new URL('http://localhost/api/v2/items/electronics/item-999'),
        req: { method: 'POST' },
        res: {},
        services: {},
        directory: {},
        sendJson: () => {},
        sendJsonUnredacted: () => {},
        readJson: async () => ({}),
      };

      const handled = await dispatchCustomRoute(baseCtx.req, baseCtx.res, baseCtx);
      expect(handled).toBe(true);
      expect(receivedParams.category).toBe('electronics');
      expect(receivedParams.id).toBe('item-999');
    });

    it('ignores non-matching routes', async () => {
      const testRoute: ServerRoute = {
        name: 'other_route',
        method: 'GET',
        path: '/api/v2/other',
        handler: async () => {},
      };

      registerServerRoute(testRoute);

      const baseCtx: any = {
        url: new URL('http://localhost/api/v2/unmatched'),
        req: { method: 'GET' },
        res: {},
        services: {},
        directory: {},
        sendJson: () => {},
        sendJsonUnredacted: () => {},
        readJson: async () => ({}),
      };

      const handled = await dispatchCustomRoute(baseCtx.req, baseCtx.res, baseCtx);
      expect(handled).toBe(false);
    });
  });

  describe('Route & Engine Validation', () => {
    it('validates server route proposals correctly', () => {
      const valid = validateRouteProposal({
        name: 'custom_status',
        source: "import type { ServerRoute } from './registry.js'; export const route: ServerRoute = { name: 'custom_status', method: 'GET', path: '/api/v2/status', handler: async () => {} };",
        test: "import { describe, it, expect } from 'vitest'; import { route } from '../src/core/server/routes/custom_status.js'; describe('custom_status', () => { it('runs', () => { expect(1).toBe(1); }); });",
      });
      expect(valid.errors).toHaveLength(0);

      const invalidName = validateRouteProposal({
        name: 'Invalid-Name!',
        source: 'export const route = {};',
        test: 'expect(1).toBe(1);',
      });
      expect(invalidName.errors.some((e) => e.includes('valid route file name'))).toBe(true);

      const missingExport = validateRouteProposal({
        name: 'valid_name',
        source: 'const handler = () => {};',
        test: "expect(1).toBe(1); // valid_name",
      });
      expect(missingExport.errors.some((e) => e.includes('export `const route`'))).toBe(true);
    });

    it('validates core engine upgrade proposals correctly', () => {
      const valid = validateEngineUpgradeProposal({
        targetPath: 'src/core/pipelines/nodes.ts',
        source: '// updated engine node logic\nexport const foo = 42;',
        test: "import { expect } from 'vitest'; expect(42).toBe(42);",
      });
      expect(valid.errors).toHaveLength(0);

      const outsideCore = validateEngineUpgradeProposal({
        targetPath: 'src/ui/App.tsx',
        source: 'export const foo = 1;',
      });
      expect(outsideCore.errors.some((e) => e.includes('must be located within "src/core/"'))).toBe(true);

      const improverSelfTamper = validateEngineUpgradeProposal({
        targetPath: 'src/core/improvement/profiles/improver/profile.yaml',
        source: 'tampered: true',
      });
      expect(improverSelfTamper.errors.some((e) => e.includes('cannot directly modify its own profile definition'))).toBe(true);
    });
  });

  describe('Autonomous Application & Operations', () => {
    function createMockService(repoRoot: string) {
      const store = new ImprovementStore(':memory:');
      const fakeProfiles: any = {
        overview: () => ({ profiles: [{ id: 'assistant', builtin: false }] }),
        readFile: () => ({ content: '', own: true }),
        saveFile: () => {},
        removeFile: () => {},
        reload: () => {},
        validate: () => ({ ok: true, errors: [] }),
        routePlans: () => ({ ok: true, plans: [] }),
      };

      // Set up minimum source tree inside repoRoot
      fs.mkdirSync(path.join(repoRoot, 'src', 'core', 'app', 'ops'), { recursive: true });
      fs.mkdirSync(path.join(repoRoot, 'src', 'core', 'server', 'routes'), { recursive: true });
      fs.mkdirSync(path.join(repoRoot, 'test'), { recursive: true });
      fs.writeFileSync(path.join(repoRoot, 'src', 'core', 'app', 'host.ts'), '// host\nexport const engine = {};\n');
      fs.writeFileSync(path.join(repoRoot, 'src', 'core', 'server', 'routes', 'index.ts'), 'const customRoutes: ServerRoute[] = [];\n');

      return new ImprovementService(fakeProfiles, () => store, {
        repoRoot,
        operationNames: () => [],
      });
    }

    it('proposes and auto-applies a server route with applyProposal (skipQualityGate)', async () => {
      const s = createMockService(tmpDir);
      const proposal = s.proposeServerRoute({
        profile: 'assistant',
        name: 'user_analytics',
        source: "import type { ServerRoute } from './registry.js'; export const route: ServerRoute = { name: 'user_analytics', method: 'GET', path: '/api/v2/analytics', handler: async (ctx) => { ctx.sendJson(ctx.res, 200, { active: 10 }); } };",
        test: "import { describe, it, expect } from 'vitest'; import { route } from '../src/core/server/routes/user_analytics.js'; describe('user_analytics', () => { it('runs', () => { expect(1).toBe(1); }); });",
        rationale: 'Exposes user analytics API.',
      });

      expect(proposal.level).toBe(4);
      expect(proposal.status).toBe('pending');

      const applied = await s.applyProposal(proposal.id, { skipQualityGate: true });
      expect(applied.status).toBe('applied');

      const routeFilePath = path.join(tmpDir, 'src', 'core', 'server', 'routes', 'user_analytics.ts');
      const testFilePath = path.join(tmpDir, 'test', 'server_route_user_analytics.test.ts');
      const indexFilePath = path.join(tmpDir, 'src', 'core', 'server', 'routes', 'index.ts');

      expect(fs.existsSync(routeFilePath)).toBe(true);
      expect(fs.existsSync(testFilePath)).toBe(true);
      expect(fs.readFileSync(indexFilePath, 'utf8')).toContain("user_analyticsRoute");
    });

    it('proposes and auto-applies a core engine upgrade with applyProposal (skipQualityGate)', async () => {
      const s = createMockService(tmpDir);
      const targetCoreFile = 'src/core/pipelines/sample_node.ts';
      const proposal = s.proposeEngineUpgrade({
        profile: 'assistant',
        target: targetCoreFile,
        source: '// Sample Node Engine Logic\nexport const executeSample = () => ({ status: "OK" });\n',
        test: "import { describe, it, expect } from 'vitest'; import { executeSample } from '../src/core/pipelines/sample_node.js'; describe('sample_node', () => { it('works', () => { expect(executeSample().status).toBe('OK'); }); });",
        rationale: 'Adds sample node to core pipeline engine.',
      });

      expect(proposal.level).toBe(4);
      expect(proposal.status).toBe('pending');

      const applied = await s.applyProposal(proposal.id, { skipQualityGate: true });
      expect(applied.status).toBe('applied');

      const fullTarget = path.join(tmpDir, targetCoreFile);
      expect(fs.existsSync(fullTarget)).toBe(true);
      expect(fs.readFileSync(fullTarget, 'utf8')).toContain('executeSample');
    });

    it('handles server route proposal operations end-to-end via improvementOperations', async () => {
      const s = createMockService(tmpDir);
      const ops = createImprovementOperations(() => s);

      const ev = ops.collect_server_evidence({ target: 'server/routes/cloud_health' }, {} as any) as any;
      expect(ev.name).toBe('cloud_health');
      expect(ev.target).toBe('src/core/server/routes/cloud_health.ts');

      const submitResult = (await ops.submit_server_route_proposal(
        {
          profile: 'assistant',
          target: ev.target,
          reply: {
            change: true,
            name: 'cloud_health',
            source: "import type { ServerRoute } from './registry.js'; export const route: ServerRoute = { name: 'cloud_health', method: 'GET', path: '/api/v2/cloud/health', handler: async (ctx) => { ctx.sendJson(ctx.res, 200, { healthy: true }); } };",
            test: "import { describe, it, expect } from 'vitest'; import { route } from '../src/core/server/routes/cloud_health.js'; describe('cloud_health', () => { it('checks health', () => { expect(1).toBe(1); }); });",
            rationale: 'Provides health monitoring route.',
          },
          autoApply: true,
          skipQualityGate: true,
        },
        {} as any
      )) as any;

      expect(submitResult.submitted).toBe(true);
      expect(submitResult.applied).toBe(true);
      expect(submitResult.status).toBe('applied');

      const writtenRoute = path.join(tmpDir, 'src', 'core', 'server', 'routes', 'cloud_health.ts');
      expect(fs.existsSync(writtenRoute)).toBe(true);
    });

    it('rolls back server route proposal cleanly if Quality Gate fails', async () => {
      const s = createMockService(tmpDir);
      const proposal = s.proposeServerRoute({
        profile: 'assistant',
        name: 'failing_route',
        source: "import type { ServerRoute } from './registry.js'; export const route: ServerRoute = { name: 'failing_route', method: 'GET', path: '/api/v2/fail', handler: async () => {} };",
        test: "import { describe, it, expect } from 'vitest'; import { route } from '../src/core/server/routes/failing_route.js'; describe('failing', () => { it('runs', () => { expect(1).toBe(1); }); });",
        rationale: 'Valid proposal that fails Quality Gate in mock repo without tsconfig.',
      });
      expect(proposal.status).toBe('pending');

      // Without skipQualityGate, typecheck will run in mock tmpDir (which has no tsconfig) and fail
      await expect(s.applyProposal(proposal.id, { skipQualityGate: false })).rejects.toThrow(/Quality Gate failed/);

      const sourcePath = path.join(tmpDir, 'src', 'core', 'server', 'routes', 'failing_route.ts');
      const testPath = path.join(tmpDir, 'test', 'server_route_failing_route.test.ts');
      expect(fs.existsSync(sourcePath)).toBe(false);
      expect(fs.existsSync(testPath)).toBe(false);

      const fetched = s.get(proposal.id);
      expect(fetched.status).toBe('invalid');
      expect(fetched.note).toContain('Quality Gate failed');
    });

    it('puts an engine file back as it was when the Quality Gate fails, and removes the test it brought', async () => {
      const s = createMockService(tmpDir);
      const target = 'src/core/pipelines/existing_node.ts';
      const fullTarget = path.join(tmpDir, target);
      const original = '// the version that works\nexport const run = () => 1;\n';
      fs.mkdirSync(path.dirname(fullTarget), { recursive: true });
      fs.writeFileSync(fullTarget, original);

      const proposal = s.proposeEngineUpgrade({
        profile: 'assistant',
        target,
        source: '// a replacement the gate will refuse\nexport const run = () => 2;\n',
        test: "import { describe, it, expect } from 'vitest'; import { run } from '../src/core/pipelines/existing_node.js'; describe('existing_node', () => { it('runs', () => { expect(run()).toBe(2); }); });",
        rationale: 'Replaces a file that exists; the mock repo has no tsconfig, so the gate fails.',
      });

      await expect(s.applyProposal(proposal.id, { skipQualityGate: false })).rejects.toThrow(/Quality Gate failed/);

      expect(fs.readFileSync(fullTarget, 'utf8')).toBe(original);
      expect(fs.readdirSync(path.join(tmpDir, 'test')).filter((f) => f.startsWith('engine_'))).toEqual([]);
      const stored = s.get(proposal.id);
      expect(stored.status).toBe('invalid');
      expect(stored.note).toMatch(/Quality Gate failed: Typecheck failed/);
    }, 60_000);

    it('removes a new engine file when the Quality Gate fails', async () => {
      const s = createMockService(tmpDir);
      const target = 'src/core/pipelines/brand_new_node.ts';
      const proposal = s.proposeEngineUpgrade({
        profile: 'assistant',
        target,
        source: '// new\nexport const run = () => 1;\n',
        test: "import { describe, it, expect } from 'vitest'; import { run } from '../src/core/pipelines/brand_new_node.js'; describe('brand_new_node', () => { it('runs', () => { expect(run()).toBe(1); }); });",
        rationale: 'Adds a file; the gate fails, so it must not be left behind.',
      });

      await expect(s.applyProposal(proposal.id, { skipQualityGate: false })).rejects.toThrow(/Quality Gate failed/);

      expect(fs.existsSync(path.join(tmpDir, target))).toBe(false);
      expect(s.get(proposal.id).status).toBe('invalid');
    }, 60_000);

    it('shows a directory target as a file listing instead of failing with EISDIR', () => {
      const s = createMockService(tmpDir);
      const dir = path.join(tmpDir, 'src', 'core', 'runtime');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'alpha.ts'), 'export const a = 1;\n');
      fs.writeFileSync(path.join(dir, 'alpha.test.ts'), 'export {};\n');
      fs.mkdirSync(path.join(dir, 'nested'));

      const evidence = s.engineEvidenceFor('assistant', 'src/core/runtime');

      expect(evidence.currentContent).toContain('is a directory');
      expect(evidence.currentContent).toContain('src/core/runtime/alpha.ts');
      expect(evidence.currentContent).not.toContain('alpha.test.ts');
      expect(evidence.currentContent).not.toContain('nested');
    });

    it('rejects an engine upgrade whose target is a directory, and never writes over it', async () => {
      const s = createMockService(tmpDir);
      fs.mkdirSync(path.join(tmpDir, 'src', 'core', 'runtime'), { recursive: true });

      const proposal = s.proposeEngineUpgrade({
        profile: 'assistant',
        target: 'src/core/runtime',
        source: 'export const run = () => 1;\n',
        rationale: 'Names a directory instead of a file.',
      });

      expect(proposal.status).toBe('invalid');
      expect(JSON.stringify(proposal)).toMatch(/is a directory/);
      await expect(s.applyProposal(proposal.id, { skipQualityGate: true })).rejects.toThrow();
      expect(fs.statSync(path.join(tmpDir, 'src', 'core', 'runtime')).isDirectory()).toBe(true);
    });

    it('keeps the process answering while the Quality Gate runs', async () => {
      const s = createMockService(tmpDir);
      const proposal = s.proposeServerRoute({
        profile: 'assistant',
        name: 'slow_gate_route',
        source: "import type { ServerRoute } from './registry.js'; export const route: ServerRoute = { name: 'slow_gate_route', method: 'GET', path: '/api/v2/slow', handler: async () => {} };",
        test: "import { describe, it, expect } from 'vitest'; import { route } from '../src/core/server/routes/slow_gate_route.js'; describe('slow', () => { it('runs', () => { expect(1).toBe(1); }); });",
        rationale: 'The gate runs pnpm in a directory with no tsconfig, which takes a moment and then fails.',
      });

      // A timer that can only fire while the event loop is free: a blocking gate (spawnSync) would leave it at 0
      let ticks = 0;
      const timer = setInterval(() => ticks++, 10);
      try {
        await expect(s.applyProposal(proposal.id, { skipQualityGate: false })).rejects.toThrow(/Quality Gate failed/);
      } finally {
        clearInterval(timer);
      }
      expect(ticks).toBeGreaterThan(5);
    }, 60_000);

    it('dispatches custom routes over a live HTTP server', async () => {
      let routeExecuted = false;
      const customRoute: ServerRoute = {
        name: 'live_test',
        method: 'GET',
        path: '/api/v2/live-status',
        handler: async (ctx) => {
          routeExecuted = true;
          ctx.sendJson(ctx.res, 200, { online: true });
        },
      };
      registerServerRoute(customRoute);

      const server = http.createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost');
        const handled = await dispatchCustomRoute(req, res, {
          url,
          req,
          res,
          services: {},
          directory: {} as any,
          pick: () => ({} as any),
          sendJson: (r, status, data) => {
            r.writeHead(status, { 'content-type': 'application/json' });
            r.end(JSON.stringify(data));
          },
          sendJsonUnredacted: (r, status, data) => {
            r.writeHead(status, { 'content-type': 'application/json' });
            r.end(JSON.stringify(data));
          },
          readJson: async () => ({}),
        });
        if (!handled) {
          res.writeHead(404);
          res.end('Not found');
        }
      });

      await new Promise<void>((resolve) => server.listen(0, resolve));
      const port = (server.address() as any).port;

      try {
        const res = await fetch(`http://127.0.0.1:${port}/api/v2/live-status`);
        expect(res.status).toBe(200);
        const data = await res.json();
        expect(data.online).toBe(true);
        expect(routeExecuted).toBe(true);
      } finally {
        server.close();
      }
    });
  });
});
