import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { WorkspaceStore } from '../src/core/workspace/store.js';
import { blockHash, canonicalJson, rootKey, verifyChain, workspaceIdOf, ZERO_HASH } from '../src/core/workspace/identity.js';

describe('workspace identity', () => {
  const stores: WorkspaceStore[] = [];
  const dirs: string[] = [];
  const memory = (now?: () => number) => {
    const store = new WorkspaceStore(':memory:', now);
    stores.push(store);
    return store;
  };
  afterEach(async () => {
    stores.splice(0).forEach((s) => s.close());
    await Promise.all(dirs.splice(0).map((d) => fs.rm(d, { recursive: true, force: true })));
  });

  it('treats one folder as one workspace however its path is spelled', () => {
    const base = path.join(os.tmpdir(), 'My Project');
    expect(rootKey(base)).toBe(rootKey(`${base}${path.sep}`));
    expect(rootKey(base)).toBe(rootKey(path.join(base, 'sub', '..')));
    if (process.platform === 'win32') expect(rootKey(base)).toBe(rootKey(base.toUpperCase()));
  });

  it('hashes the same data the same way whatever order its keys are in', () => {
    expect(canonicalJson({ b: 1, a: [{ d: 1, c: undefined, e: 2 }] })).toBe('{"a":[{"d":1,"e":2}],"b":1}');
    const fields = { seq: 1, at: 5, kind: 'prompt.used' as const, ref: 'r', prevHash: ZERO_HASH };
    expect(blockHash({ ...fields, data: { a: 1, b: 2 } })).toBe(blockHash({ ...fields, data: { b: 2, a: 1 } }));
    expect(blockHash({ ...fields, data: { a: 1 } })).not.toBe(blockHash({ ...fields, data: { a: 2 } }));
  });

  it('gives a folder an id derived from the first block of its ledger, and the same id every time it is connected', () => {
    const store = memory();
    const first = store.open({ root: path.join(os.tmpdir(), 'alpha'), name: 'alpha', connected: true });
    expect(first.created).toBe(true);
    expect(first.identity.id).toMatch(/^ws-[0-9a-f]{24}$/);
    expect(first.identity.id).toBe(workspaceIdOf(first.identity.genesisHash));
    expect(first.identity.connections).toBe(1);

    const again = store.open({ root: path.join(os.tmpdir(), 'alpha') + path.sep, name: 'alpha', connected: true });
    expect(again.created).toBe(false);
    expect(again.identity.id).toBe(first.identity.id);
    expect(again.identity.genesisHash).toBe(first.identity.genesisHash);
    expect(again.identity.connections).toBe(2);
    expect(store.list()).toHaveLength(1);
  });

  it('gives different folders different identities, and a folder opened without connecting is not counted as connected', () => {
    const store = memory();
    const a = store.open({ root: path.join(os.tmpdir(), 'a'), name: 'a' }).identity;
    const b = store.open({ root: path.join(os.tmpdir(), 'b'), name: 'b', connected: true }).identity;
    expect(a.id).not.toBe(b.id);
    expect(a.connections).toBe(0);
    expect(b.connections).toBe(1);
  });

  it('chains every event to the one before it, and the head commits to all of them', () => {
    let clock = 1_000;
    const store = memory(() => clock++);
    const { identity } = store.open({ root: path.join(os.tmpdir(), 'chain'), name: 'chain', connected: true });
    expect(identity.blocks).toBe(1);

    const one = store.append(identity.id, 'workspace.connected', 'chain', { entries: 3 });
    const two = store.append(identity.id, 'task.created', 't1', { title: 'Do it' });
    expect(one.prevHash).toBe(identity.genesisHash);
    expect(two.prevHash).toBe(one.hash);
    expect([one.seq, two.seq]).toEqual([1, 2]);

    expect(store.get(identity.id)).toMatchObject({ blocks: 3, headHash: two.hash });
    expect(store.chain(identity.id).map((b) => b.seq)).toEqual([2, 1, 0]);
    expect(store.chain(identity.id, { limit: 1, before: 2 }).map((b) => b.seq)).toEqual([1]);
    expect(store.chain(identity.id, { kind: 'task.created' }).map((b) => b.ref)).toEqual(['t1']);
    expect(store.verify(identity.id)).toEqual({ ok: true, blocks: 3, head: two.hash });
  });

  it('notices a block that was changed, removed or forged', () => {
    let clock = 1_000;
    const store = memory(() => clock++);
    const { identity } = store.open({ root: path.join(os.tmpdir(), 'tamper'), name: 'tamper' });
    store.append(identity.id, 'task.created', 't1', { title: 'Real' });
    store.append(identity.id, 'task.settled', 't1', { outcome: 'completed' });
    const blocks = store.chain(identity.id, { limit: 10 }).reverse();

    expect(verifyChain(blocks, identity.id).ok).toBe(true);

    const edited = structuredClone(blocks);
    edited[1].data = { title: 'Forged' };
    expect(verifyChain(edited, identity.id)).toMatchObject({ ok: false, brokenAt: 1, reason: expect.stringMatching(/contents/) });

    const removed = [blocks[0], blocks[2]];
    expect(verifyChain(removed, identity.id)).toMatchObject({ ok: false });

    // A ledger cannot be passed off as another workspace's
    expect(verifyChain(blocks, 'ws-000000000000000000000000')).toMatchObject({ ok: false, brokenAt: 0, reason: expect.stringMatching(/does not belong/) });
  });

  it('keeps a payload that is too large out of the ledger instead of cutting it', () => {
    const store = memory();
    const { identity } = store.open({ root: path.join(os.tmpdir(), 'big'), name: 'big' });
    const block = store.append(identity.id, 'task.created', 'big', { text: 'x'.repeat(20_000) });
    expect(block.data).toMatchObject({ truncated: true });
    expect(store.verify(identity.id).ok).toBe(true);
  });

  it('keeps each workspace in a database of its own, and finds it again after a restart', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ws-store-'));
    dirs.push(dir);
    const first = new WorkspaceStore(dir);
    const { identity } = first.open({ root: path.join(dir, 'proj'), name: 'proj', connected: true });
    first.append(identity.id, 'task.created', 't1', { title: 'Persisted' });
    first.record(identity.id, 'prompts', 'gap:tests', 'tests', 'used');
    first.close();

    const files = await fs.readdir(dir);
    expect(files).toContain('registry.db');
    expect(files).toContain(`${identity.id}.db`);

    const second = new WorkspaceStore(dir);
    stores.push(second);
    const reopened = second.find(path.join(dir, 'proj'));
    expect(reopened).toMatchObject({ id: identity.id, genesisHash: identity.genesisHash, blocks: 2 });
    expect(second.verify(identity.id).ok).toBe(true);
    expect(second.feedback(identity.id, 'prompts')).toMatchObject([{ key: 'gap:tests', used: 1 }]);
  });

  it('answers 404 for a workspace it does not know', () => {
    const store = memory();
    expect(() => store.require('ws-nope')).toThrow(/Unknown workspace/);
    expect(() => store.append('ws-nope', 'task.created', 'x')).toThrow(/Unknown workspace/);
  });
});
