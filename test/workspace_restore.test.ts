import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { WorkspaceStore } from '../src/core/workspace/store.js';
import { restoreWorkspaceRoot } from '../src/core/workspace/restore.js';
import { getWorkspaceRoot, setWorkspaceRoot } from '../src/core/runtime/tools.js';

describe('restoreWorkspaceRoot', () => {
  let base: string;
  let before: string;
  let clock: number;

  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), 'ws-restore-'));
    before = getWorkspaceRoot();
    clock = 1000;
  });
  afterEach(() => {
    setWorkspaceRoot(before);
    rmSync(base, { recursive: true, force: true });
  });

  const store = () => new WorkspaceStore(':memory:', () => ++clock);
  const connect = (s: WorkspaceStore, root: string) => s.open({ root, name: path.basename(root), connected: true });

  it('takes the folder connected last as the working folder', () => {
    const s = store();
    connect(s, path.join(base));
    expect(restoreWorkspaceRoot(s, [[]])).toBe(path.resolve(base));
    expect(getWorkspaceRoot()).toBe(path.resolve(base));
  });

  it('skips a folder that is gone or that no application may target', () => {
    const s = store();
    const allowed = mkdtempSync(path.join(base, 'ok-'));
    const outside = mkdtempSync(path.join(tmpdir(), 'ws-outside-'));
    try {
      connect(s, allowed);
      connect(s, outside);
      connect(s, path.join(base, 'deleted'));
      expect(restoreWorkspaceRoot(s, [[base]])).toBe(path.resolve(allowed));
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('leaves the default alone when nothing qualifies', () => {
    const s = store();
    connect(s, base);
    expect(restoreWorkspaceRoot(s, [[path.join(base, 'elsewhere')]])).toBeUndefined();
    expect(getWorkspaceRoot()).toBe(before);
  });

  it('skips an empty legacy ./workspace when PIPELINE_WORKSPACE points to a non-empty folder', () => {
    const s = store();
    const projectDir = mkdtempSync(path.join(base, 'project-'));
    const emptyLegacy = mkdtempSync(path.join(base, 'workspace-'));
    writeFileSync(path.join(projectDir, 'package.json'), '{}');
    connect(s, emptyLegacy);

    const restored = restoreWorkspaceRoot(s, [[]], {
      env: { PIPELINE_WORKSPACE: projectDir },
      legacyDefaultDir: emptyLegacy,
    });
    expect(restored).toBeUndefined();
    expect(getWorkspaceRoot()).toBe(before);
  });
});
