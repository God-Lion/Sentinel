import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkpointDatabase, openDatabase } from '../src/core/utils/sqlite_file.js';
import { PIPELINE_DB_REGISTRY, checkEnvExampleDrift } from '../src/core/utils/db_registry.js';
import { exportSessionBundle, verifySessionBundle } from '../src/core/utils/session_export.js';
import { ChatStore } from '../src/core/chat/store.js';
import { BoardStore } from '../src/core/board/store.js';

describe('Phase 4: State Consolidation & WAL-Safe Bundle Verification', () => {
  it('checkpoints active WAL SQLite databases cleanly and ignores :memory:', () => {
    expect(checkpointDatabase(':memory:')).toBeNull();

    const dir = mkdtempSync(join(tmpdir(), 'agentp-wal-'));
    try {
      const dbPath = join(dir, 'test.db');
      const db = openDatabase(dbPath);
      db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT);');
      db.prepare('INSERT INTO items (val) VALUES (?)').run('hello-wal');
      const res = checkpointDatabase(db, 'PASSIVE');
      expect(res).not.toBeNull();
      expect(res!.busy).toBe(0);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exports and verifies a session bundle under active writes with zero corruption', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agentp-bundle-'));
    const dbDir = join(dir, 'db');
    const outDir = join(dir, 'exports');
    const chat = new ChatStore(join(dbDir, 'chat.db'));
    const board = new BoardStore(join(dbDir, 'board.db'));
    try {
      const conv = chat.create({ title: 'Active write chat' });
      chat.append(conv.id, { role: 'user', content: 'before export' });
      board.insert(
        {
          id: 'TASK-WAL-1',
          app: 'software_engineering',
          title: 'Active task',
          description: 'desc',
          status: 'todo',
          assignee: { kind: 'profile', id: 'software_engineering' },
          priority: 1,
          highImpact: false,
          autonomous: false,
          targetDirectory: '.',
          workspaceRoot: dir,
          budgetUsd: 5,
          verificationCommands: null,
          requireChanges: false,
          readOnly: false,
          referenceArtifactIds: null,
          envProbes: null,
          origin: 'user',
          createdBy: 'owner',
          parentTaskId: null,
          rootTaskId: 'TASK-WAL-1',
          depth: 0,
          sourceArtifactIds: [],
          fingerprint: null,
          createdByRunId: null,
          goalId: null,
        },
        Date.now()
      );

      // Keep both DB handles open and actively writing while exporting
      const exportPromise = exportSessionBundle({
        rootDir: dir,
        dbDir,
        outputDir: outDir,
        label: 'active-writes',
        git: async () => '',
      });
      chat.append(conv.id, { role: 'assistant', content: 'concurrent write during export' });

      const result = await exportPromise;
      expect(result.manifest.databases.map((d) => d.name).sort()).toEqual(['board.db', 'chat.db']);

      const verification = verifySessionBundle(result.filePath);
      expect(verification.ok).toBe(true);
      expect(verification.issues).toEqual([]);
      expect(verification.checkedDatabases).toBe(2);
    } finally {
      chat.close();
      board.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces zero drift between PIPELINE_*_DB / security registry and .env.example', () => {
    expect(PIPELINE_DB_REGISTRY.length).toBeGreaterThanOrEqual(15);
    const liveReport = checkEnvExampleDrift();
    expect(liveReport.hasDrift).toBe(false);
    expect(liveReport.missingDbVars).toEqual([]);
    expect(liveReport.missingSecurityVars).toEqual([]);

    // Synthetic drift detection test
    const dir = mkdtempSync(join(tmpdir(), 'agentp-drift-'));
    try {
      const incomplete = join(dir, '.env.example');
      writeFileSync(incomplete, '# PIPELINE_CHAT_DB=db/chat.db\n', 'utf8');
      const drift = checkEnvExampleDrift(incomplete);
      expect(drift.hasDrift).toBe(true);
      expect(drift.missingDbVars).toContain('PIPELINE_BOARD_DB');
      expect(drift.missingSecurityVars).toContain('PIPELINE_A2A_CONTEXT_SECRET');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
