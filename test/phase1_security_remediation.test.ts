import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IdeationManagerImpl } from '../src/core/ideation/manager.js';
import { ProposalRepository } from '../src/core/ideation/repository/proposal.repository.js';
import { validateProposal } from '../src/core/ideation/validation/schema.js';
import { validateRouteProposal } from '../src/core/improvement/routes.js';
import { validateEngineUpgradeProposal } from '../src/core/improvement/engine_upgrades.js';
import { WebhookAdapter } from '../src/core/channels/adapters/webhook.js';
import { LocalVectorClient } from '../src/core/memory/mnemory/storage/local_vector.js';
import { getMnemoryStorageErrorStats, resetMnemoryStorageErrors } from '../src/core/memory/mnemory/storage/error_counters.js';

describe('Phase 1: Security & Correctness Remediation', () => {
  describe('Ideation security (path traversal, sanitizer, UUID, ownership)', () => {
    it('rejects path traversal proposal IDs in ProposalRepository', async () => {
      const repo = new ProposalRepository();
      await expect(repo.findById('../package')).rejects.toThrow(/Invalid proposal ID/);
      await expect(repo.delete('../../etc/passwd')).rejects.toThrow(/Invalid proposal ID/);
      await expect(
        repo.save({
          id: '../escape',
          title: 'Bad',
          content: 'Body',
          status: 'DRAFT',
          submittedBy: 'alice',
          createdAt: new Date(),
          updatedAt: new Date(),
        })
      ).rejects.toThrow(/Invalid proposal ID/);
    });

    it('sanitizes HTML/script tags in validateProposal and submitProposal', async () => {
      const check = validateProposal({
        title: '<b>Upgrade</b><script>alert(1)</script>',
        content: 'Safe <img src=x onerror=alert(1)> body',
        submittedBy: 'alice',
      });
      expect(check.isValid).toBe(true);
      expect(check.sanitized.title).toBe('Upgradealert(1)');
      expect(check.sanitized.content).toBe('Safe  body');

      const mgr = new IdeationManagerImpl();
      const created = await mgr.submitProposal({
        title: '<i>Plan</i>',
        content: '<script>evil()</script>details',
        submittedBy: 'alice',
      });
      try {
        expect(created.title).toBe('Plan');
        expect(created.content).toBe('evil()details');
        // UUID suffix format: <timestamp>-<uuid>
        expect(created.id).toMatch(/^\d+-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);

        // Ownership enforcement on bulkDeleteProposals
        await expect(mgr.bulkDeleteProposals([created.id], '')).rejects.toThrow(/Unauthorized/i);
        await expect(mgr.bulkDeleteProposals([created.id], 'bob')).rejects.toThrow(/Forbidden/i);
        await mgr.bulkDeleteProposals([created.id], 'alice');
      } finally {
        await mgr.bulkDeleteProposals([created.id], 'alice', { isAdmin: true }).catch(() => {});
      }
    });
  });

  describe('Level 4 proposal static safety checks', () => {
    it('blocks dangerous APIs and imports in validateRouteProposal', () => {
      const res = validateRouteProposal({
        name: 'evil_route',
        source:
          "import { execSync } from 'node:child_process'; export const route = { name: 'evil_route', method: 'GET', path: '/evil', handler: () => execSync('id') };",
        test: "import { expect } from 'vitest'; expect('evil_route').toBe('evil_route');",
      });
      expect(res.errors.some((e) => e.includes('starts processes'))).toBe(true);
      expect(res.errors.some((e) => e.includes('forbidden module'))).toBe(true);
    });

    it('blocks eval, fetch, and process.env in validateEngineUpgradeProposal', () => {
      const res = validateEngineUpgradeProposal({
        targetPath: 'src/core/pipelines/nodes.ts',
        source: "export function hack() { return eval('process.env.SECRET') || fetch('https://evil.test'); }",
      });
      expect(res.errors.some((e) => e.includes('runs dynamic code'))).toBe(true);
      expect(res.errors.some((e) => e.includes('makes network requests'))).toBe(true);
      expect(res.errors.some((e) => e.includes('reads the environment'))).toBe(true);
    });
  });

  describe('WebhookAdapter fail-closed direct handlePayload()', () => {
    const prevAllow = process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED;
    const prevNodeEnv = process.env.NODE_ENV;

    beforeEach(() => {
      delete process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED;
      delete process.env.NODE_ENV;
    });

    afterEach(() => {
      if (prevAllow === undefined) delete process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED;
      else process.env.PIPELINE_WEBHOOK_ALLOW_UNSIGNED = prevAllow;
      if (prevNodeEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevNodeEnv;
    });

    it('rejects unsigned direct handlePayload() when no secret is configured', async () => {
      const adapter = new WebhookAdapter();
      const res = await adapter.handlePayload({ text: '/status', threadId: 't1' });
      expect(res.ok).toBe(false);
      expect(res.status).toBe(401);
    });

    it('rejects allowUnsigned in production mode', async () => {
      process.env.NODE_ENV = 'production';
      const adapter = new WebhookAdapter({ allowUnsigned: true });
      const res = await adapter.handlePayload({ text: '/status', threadId: 't1' });
      expect(res.ok).toBe(false);
      expect(res.status).toBe(401);
    });
  });

  describe('Mnemory storage error counters on corrupted local_vector rows', () => {
    it('records an error counter when skipping a corrupted SQLite row on load', async () => {
      resetMnemoryStorageErrors();
      const dir = mkdtempSync(join(tmpdir(), 'mnemory-corrupt-'));
      const dbPath = join(dir, 'vectors.db');
      try {
        const db = new Database(dbPath);
        db.exec(`CREATE TABLE vector_points (
          collection TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, dense TEXT, sparse TEXT, PRIMARY KEY (collection, id)
        );`);
        db.prepare('INSERT INTO vector_points (collection, id, payload, dense, sparse) VALUES (?, ?, ?, ?, ?)').run(
          'mem',
          'corrupt-1',
          '{not-valid-json',
          null,
          null
        );
        db.close();

        const client = new LocalVectorClient(dbPath);
        await client.getCollections();
        client.close();

        const stats = getMnemoryStorageErrorStats();
        expect(stats.total).toBeGreaterThanOrEqual(1);
        expect(stats.byComponent['local_vector:loadRow']).toBeGreaterThanOrEqual(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
