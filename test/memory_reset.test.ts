import { describe, it, expect, beforeEach } from 'vitest';
import { MnemoryClient } from '../src/core/memory/mnemory/client.js';
import { LessonStore } from '../src/core/memory/lessons.js';
import { KnowledgeService } from '../src/core/server/knowledge_service.js';
import { ServiceError } from '../src/core/server/initiative_service.js';

/**
 * The Memory hub can forget one memory at a time, or wipe everything (memories, tier-2 artifacts, run lessons) with a
 * hard reset that must be asked for by name.
 */

let client: MnemoryClient;
let lessons: LessonStore;
let service: KnowledgeService;
let madeId: string;

beforeEach(async () => {
  client = new MnemoryClient({ baseUrl: 'http://127.0.0.1:1' });
  lessons = new LessonStore();
  service = new KnowledgeService({ mnemory: client, lessons: () => lessons });
  await client.remember({ content: 'Releases are cut from the main branch only.', category: 'codebase_convention', agentId: 'dev-ops' });
  await client.remember({ content: 'Every API change needs a migration note.', category: 'business_rule', agentId: 'product-manager' });
  madeId = (await client.storeArtifact({ title: 'PRD', content: 'Spec', tags: ['prd'], agentId: 'pm', taskId: 'TASK-ABC1' })).artifactId;
  lessons.record({ workspace: '/repo', outcome: 'failed', route: 'ENGINEERING_FEATURE', title: 'Add login', text: 'Typecheck failed in src/login.ts' });
});

describe('forgetting one memory', () => {
  it('removes just that memory and returns the ones left', async () => {
    const before = await client.listMemories();
    expect(before.length).toBeGreaterThan(1);

    const result = await service.memoryDelete(before[0].id);
    expect(result.deleted).toBe(true);
    expect(result.memories.map((m) => m.id)).toEqual(before.slice(1).map((m) => m.id));
  });

  it('says 404 for a memory that is not there', async () => {
    await expect(service.memoryDelete('mem-nope')).rejects.toMatchObject({ status: 404 });
  });
});

describe('hard reset', () => {
  it('refuses unless the caller sends the confirmation word, and wipes nothing when it refuses', async () => {
    for (const body of [undefined, {}, { confirm: 'reset' }, { confirm: true }]) {
      await expect(service.hardReset(body)).rejects.toBeInstanceOf(ServiceError);
    }
    expect((await client.listMemories()).length).toBeGreaterThan(0);
    expect(await client.getArtifact(madeId)).not.toBeNull();
    expect(lessons.countAll()).toBe(1);
  });

  it('empties memories, artifacts and lessons, puts nothing back, and reports what it removed', async () => {
    const memories = (await client.listMemories()).length;
    const artifacts = (await client.listArtifacts()).length;
    expect(artifacts).toBeGreaterThan(0);

    const result = await service.hardReset({ confirm: 'RESET' });
    expect(result).toMatchObject({ reset: true, removed: { memories, artifacts, lessons: 1 } });

    expect(await client.listMemories()).toEqual([]);
    expect(await client.listArtifacts()).toEqual([]);
    expect(lessons.countAll()).toBe(0);
  });
});

describe('artifacts remember the task that made them', () => {
  it('keeps the task through later edits by someone else', async () => {
    expect((await client.getArtifact(madeId))?.taskId).toBe('TASK-ABC1');

    const edited = await client.storeArtifact({ artifactId: madeId, title: 'PRD', content: 'Spec v2', agentId: 'architect' });
    expect(edited.version).toBe(2);
    expect(edited.taskId).toBe('TASK-ABC1');
  });
});
