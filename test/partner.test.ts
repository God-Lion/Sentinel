import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { setRepoPath, getRepoPath, resolveSafePath, readFile, writeFile, readFileTool, writeFileTool, runTestOrBuildTool, runClaudeCodeEngineerTool, auditZeroTrustPolicy, auditZeroTrustPolicyTool } from '../src/core/index.js';
import { godlion } from './support/apps.js'; // the application whose agents these tests use
import { invokeTool } from '../src/core/utils/tool_helper.js';

const { getAgent } = godlion;
const devOpsAgent = getAgent('dev-ops');

describe('Operational repository tools & Zero-Trust code audit', () => {
  let mockRepoDir: string;

  beforeAll(async () => {
    mockRepoDir = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-repo-'));
    setRepoPath(mockRepoDir);

    // Create mock repository layout mimicking AdonisJS 7 (Authentication) and React 19 (boilerplate)
    await fs.mkdir(path.join(mockRepoDir, 'Authentication', 'app', 'jobs'), { recursive: true });
    await fs.mkdir(path.join(mockRepoDir, 'boilerplate', 'src', 'components'), { recursive: true });
    await fs.mkdir(path.join(mockRepoDir, 'infra'), { recursive: true });

    // Seed mock files
    await fs.writeFile(
      path.join(mockRepoDir, 'Authentication', 'adonisrc.ts'),
      'export default defineConfig({\n  // queue_provider: () => import("@rlanz/bull-queue/queue_provider")\n});'
    );
    await fs.writeFile(
      path.join(mockRepoDir, 'boilerplate', 'package.json'),
      JSON.stringify({ name: 'serafort-boilerplate', version: '1.0.0', dependencies: { react: '^19.0.0' } })
    );
  });

  afterAll(async () => {
    try {
      await fs.rm(mockRepoDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup
    }
  });

  describe('Repository Inspection & Mutation Tools', () => {
    it('reads files accurately across Authentication and boilerplate directories', async () => {
      const content = await readFile('Authentication/adonisrc.ts');
      expect(content).toContain('defineConfig');

      const pkgContent = await readFile('boilerplate/package.json');
      expect(JSON.parse(pkgContent).name).toBe('serafort-boilerplate');
    });

    it('writes and updates code safely inside repository sandbox', async () => {
      const jobCode = 'export class ScimSyncJob { async handle() { return true; } }';
      const res = await writeFile('Authentication/app/jobs/scim_sync.ts', jobCode);
      expect(res.bytesWritten).toBeGreaterThan(0);

      const written = await readFile('Authentication/app/jobs/scim_sync.ts');
      expect(written).toBe(jobCode);
    });

    it('prevents directory traversal escaping the Serafort repository boundary', () => {
      expect(() => {
        resolveSafePath('../../../Windows/System32');
      }).toThrow(/Security Violation/);

      expect(() => {
        resolveSafePath('../../etc/shadow');
      }).toThrow(/Security Violation/);
    });

    it('executes readFileTool and writeFileTool via ADK tool helper', async () => {
      const writeRes = await invokeTool(writeFileTool, {
        filePath: 'infra/healthcheck.sh',
        content: '#!/bin/bash\ncurl -f http://localhost:3333/health || exit 1',
      });
      expect(writeRes.status).toBe('SUCCESS');

      const readRes = await invokeTool(readFileTool, {
        filePath: 'infra/healthcheck.sh',
      });
      expect(readRes.status).toBe('SUCCESS');
      expect(readRes.content).toContain('curl -f');
    });

    it('runs test or build commands safely with simulation fallback', async () => {
      const buildRes = await invokeTool(runTestOrBuildTool, {
        subDirectory: 'boilerplate',
        command: 'pnpm build',
      });
      expect(buildRes.status).toBe('SUCCESS');
      expect(buildRes.simulated).toBe(true);
    });

    it('reports BLOCKED when runClaudeCodeEngineerTool cannot reach Claude Code in tests', async () => {
      const claudeRes = await invokeTool(runClaudeCodeEngineerTool, {
        prompt: 'Uncomment queue_provider in adonisrc.ts and bind Redis connection',
        subDirectory: 'Authentication',
        allowedTools: 'Read,Edit',
        maxTurns: 3,
      });
      expect(claudeRes.status).toBe('BLOCKED');
      expect(claudeRes.simulated).toBe(true);
      expect(claudeRes.error).toMatch(/Claude Code is unavailable/);
    });
  });

  describe('Zero-Trust Policy & Code Audit Tool', () => {
    it('detects un-scoped database queries risking cross-tenant leaks', () => {
      const riskySnippet = 'const users = await db.query("SELECT * FROM users WHERE active = true");';
      const audit = auditZeroTrustPolicy('app/controllers/user_controller.ts', riskySnippet);

      expect(audit.passed).toBe(false);
      expect(audit.tenantScopeCompliant).toBe(false);
      expect(audit.findings[0]).toContain('tenant-scope risk');
    });

    it('detects static administrative roles violating Zero Standing Privilege (ZSP)', () => {
      const staticAdmin = 'const grant = { userId: "usr_123", role: "admin" };';
      const audit = auditZeroTrustPolicy('app/services/access_service.ts', staticAdmin);

      expect(audit.passed).toBe(false);
      expect(audit.zspEnforced).toBe(false);
      expect(audit.findings.some(f => f.includes('Zero Standing Privilege'))).toBe(true);
    });

    it('detects session revocation missing immediate Redis 7 blacklist synchronization', () => {
      const badRevocation = 'async function revokeSession(id) { await db.deleteSession(id); }';
      const audit = auditZeroTrustPolicy('app/services/session_service.ts', badRevocation);

      expect(audit.passed).toBe(false);
      expect(audit.redisRevocationActive).toBe(false);
      expect(audit.findings.some(f => f.includes('Redis 7 token blacklist'))).toBe(true);
    });

    it('passes compliant zero-trust code snippet', () => {
      const compliantSnippet = `
        await withTenantTransaction(tenantId, async (client) => {
          await client.query("SELECT * FROM tenant_data");
        });
        const elevation = { role: 'admin', expiresAt: new Date(Date.now() + 3600000) };
        await redis.sadd('blacklist:tokens', tokenId);
      `;
      const audit = auditZeroTrustPolicy('app/middleware/auth.ts', compliantSnippet);

      expect(audit.passed).toBe(true);
      expect(audit.tenantScopeCompliant).toBe(true);
      expect(audit.zspEnforced).toBe(true);
      expect(audit.redisRevocationActive).toBe(true);
    });
  });

  describe('Agent Definitions', () => {
    it('keeps the DevOps agent review-only', () => {
      expect(devOpsAgent.name).toBe('DevOpsAgent');
      // Review-only in the pipeline: it must not write files or run commands (see quality_gate_rollback.test.ts)
      // (read + list, so it looks paths up instead of guessing them)
      expect(devOpsAgent.tools.length).toBe(2);
    });
  });
});
