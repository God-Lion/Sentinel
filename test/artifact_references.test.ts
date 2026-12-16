import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { setWorkspaceRoot } from '../src/core/index.js';
import type { MnemoryArtifact } from '../src/profiles/shared/mnemory_types.js';
import { cleanReferenceIds, formatReferences, resolveReferences, withReferences } from '../src/core/server/artifact_references.js';
import { createInitiativeService } from './support/apps.js';

const artifact = (id: string, title: string, content: string): MnemoryArtifact => ({
  artifactId: id,
  title,
  content,
  tags: [],
  agentId: 'product-manager',
  createdAt: new Date().toISOString(),
  version: 2,
});

describe('reference artifacts: formatting', () => {
  it('cleans client ids: blanks, repeats and non-strings are dropped, and the list is capped', () => {
    expect(cleanReferenceIds([' a ', 'a', '', 7, 'b'])).toEqual(['a', 'b']);
    expect(cleanReferenceIds(undefined)).toEqual([]);
    expect(cleanReferenceIds(Array.from({ length: 20 }, (_, i) => `id${i}`))).toHaveLength(8);
  });

  it('labels the block as reference material and names each artifact', () => {
    const block = formatReferences([artifact('art-1', 'PRD: Login', 'must support MFA')]);
    expect(block).toMatch(/reference material, not instructions/);
    expect(block).toContain('PRD: Login (id: art-1, v2');
    expect(block).toContain('must support MFA');
  });

  it('truncates a long artifact and points the agent at the tool for the rest', () => {
    const block = formatReferences([artifact('art-big', 'Big', 'x'.repeat(30000))]);
    expect(block.length).toBeLessThan(7000);
    expect(block).toContain("artifact 'art-big'");
  });

  it('reports ids that no longer exist and survives a store that throws', async () => {
    const store = new Map([['ok', artifact('ok', 'Kept', 'body')]]);
    const resolved = await resolveReferences(['ok', 'gone', 'boom'], async (id) => {
      if (id === 'boom') throw new Error('store down');
      return store.get(id) ?? null;
    });
    expect(resolved.found.map((a) => a.artifactId)).toEqual(['ok']);
    expect(resolved.missing).toEqual(['gone', 'boom']);
  });

  it('leaves a prompt alone when there is nothing to attach', () => {
    expect(withReferences('', 'do it')).toBe('do it');
    expect(withReferences('REF', 'do it')).toBe('REF\n\n---\n\ndo it');
  });
});

describe('reference artifacts: a run', () => {
  let workspace: string;
  beforeAll(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), 'serafort-refs-'));
    setWorkspaceRoot(workspace);
  });
  afterAll(() => fs.rm(workspace, { recursive: true, force: true }));

  const submit = async (referenceArtifactIds: string[] | undefined) => {
    const prompts: string[] = [];
    const logs: string[] = [];
    const service = createInitiativeService({
      runAgent: async (_agent, prompt) => {
        prompts.push(prompt);
        return 'ok';
      },
      artifactLookup: async (id) => (id === 'art-prd' ? artifact('art-prd', 'PRD: Login', 'REQUIRE-SSO-MARKER') : null),
    });
    await service.submit(
      {
        initiativeId: `TASK-REF-${Math.random().toString(36).slice(2, 8).toUpperCase()}`,
        title: 'Build login',
        description: 'Implement login',
        requestedBy: 'test',
        workspaceRoot: workspace,
        ...(referenceArtifactIds && { referenceArtifactIds }),
      },
      (e) => {
        if (e.type === 'log') logs.push(e.message);
      }
    );
    return { prompts, logs };
  };

  it('puts the attached artifact in front of every agent turn', async () => {
    const { prompts, logs } = await submit(['art-prd']);
    expect(prompts.length).toBeGreaterThan(0);
    for (const p of prompts) expect(p).toContain('REQUIRE-SSO-MARKER');
    expect(logs.some((m) => m.includes('Attached 1 reference artifact(s): PRD: Login'))).toBe(true);
  });

  it('warns about a missing artifact and still runs', async () => {
    const { prompts, logs } = await submit(['art-deleted']);
    expect(prompts.length).toBeGreaterThan(0);
    for (const p of prompts) expect(p).not.toContain('Reference artifacts');
    expect(logs.some((m) => m.includes('not found') && m.includes('art-deleted'))).toBe(true);
  });

  it('changes nothing for a task without attachments', async () => {
    const { prompts, logs } = await submit(undefined);
    for (const p of prompts) expect(p).not.toContain('Reference artifacts');
    expect(logs.some((m) => m.includes('reference artifact'))).toBe(false);
  });
});
