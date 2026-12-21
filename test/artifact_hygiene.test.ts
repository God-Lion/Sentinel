import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';
import { parseWorkflow } from '../src/core/pipelines/workflows.js';
import { resolveRoute } from '../src/core/pipelines/router.js';
import { MnemoryClient } from '../src/core/memory/mnemory/client.js';

describe('Artifact Hygiene & Backend Archetype Routing', () => {
  it('bypasses ux_ui_design on backend/CLI/audit strategic tasks while keeping it on UI tasks', () => {
    const pipelinePath = path.resolve('src/profiles/godlion/workflows/devlopement/pipeline.yaml');
    const stubAgents = new Proxy(new Map<string, any>(), {
      get(target, prop, receiver) {
        if (prop === 'has') return () => true;
        if (prop === 'get') return (name: string) => ({ name });
        return Reflect.get(target, prop, receiver);
      },
    });
    const def = parseWorkflow('devlopement', readFileSync(pipelinePath, 'utf8'), {
      agents: stubAgents,
      readPrompt: () => '',
    });

    const backendPlan = resolveRoute(def, {
      title: 'Background review of src/core/chat/handoff_bus.ts',
      description: 'Strategic core overhaul audit of handoff_bus.ts and CLI test:brief orchestrator',
      isHighImpact: true,
      allocatedBudgetUsd: 600,
    });
    expect(backendPlan.archetype).toBe('STRATEGIC_Devlopement');
    expect(backendPlan.stages.ux_ui_design).toBe(false);
    expect(backendPlan.bypassedAgents.some((a) => /ux|ui|design/i.test(a))).toBe(true);

    const uiPlan = resolveRoute(def, {
      title: 'Redesign dashboard bento glass theme tokens',
      description: 'Update CSS styling and component design for dark mode',
      isHighImpact: false,
    });
    expect(uiPlan.archetype).toBe('UI_UX_DESIGN');
    expect(uiPlan.stages.ux_ui_design).toBe(true);
  });

  describe('MnemoryClient artifact deduplication', () => {
    let client: MnemoryClient;

    beforeEach(() => {
      client = new MnemoryClient({ enablePersistence: false });
      client.clearAll();
    });

    it('reuses existing artifact on identical automated save and updates in place on same title', async () => {
      const a1 = await client.storeArtifact({
        title: 'Handoff Bus PRD',
        content: '# PRD\nReview src/core/chat/handoff_bus.ts\n',
        agentId: 'product-manager',
        taskId: 'TASK-MXW9I7MVEC9B',
      });

      // Exact duplicate automated save -> returns same artifactId, no version bump
      const a2 = await client.storeArtifact({
        title: 'Handoff Bus PRD',
        content: '# PRD\nReview src/core/chat/handoff_bus.ts\n',
        agentId: 'product-manager',
        taskId: 'TASK-MXW9I7MVEC9B',
      });
      expect(a2.artifactId).toBe(a1.artifactId);
      expect(a2.version).toBe(a1.version);

      // Same task + agent + title with updated content -> updates in place (v2) instead of new row
      const a3 = await client.storeArtifact({
        title: 'Handoff Bus PRD',
        content: '# PRD\nUpdated review with light-kernel gates\n',
        agentId: 'product-manager',
        taskId: 'TASK-MXW9I7MVEC9B',
      });
      expect(a3.artifactId).toBe(a1.artifactId);
      expect(a3.version).toBe(2);
      expect((await client.listArtifacts()).length).toBe(1);
    });

    it('prunes pre-existing duplicate snapshot artifacts via dedupeArtifacts()', async () => {
      client.putArtifactEntry({
        artifactId: 'art-sv8vpwk',
        title: 'Bento Design Tokens',
        content: 'v1',
        tags: [],
        agentId: 'ux-ui-designer',
        createdBy: 'ux-ui-designer',
        createdAt: '2026-12-20T19:10:00.000Z',
        updatedAt: '2026-12-20T19:10:00.000Z',
        version: 1,
        taskId: 'TASK-MXW87JO61141',
      });
      client.putArtifactEntry({
        artifactId: 'art-kdah59n',
        title: 'Bento Design Tokens',
        content: 'v2',
        tags: [],
        agentId: 'ux-ui-designer',
        createdBy: 'ux-ui-designer',
        createdAt: '2026-12-20T19:20:00.000Z',
        updatedAt: '2026-12-20T19:20:00.000Z',
        version: 1,
        taskId: 'TASK-MXW87JO61141',
      });

      const pruned = client.dedupeArtifacts();
      expect(pruned.removed).toBe(1);
      expect(pruned.kept).toBe(1);
      expect(pruned.removedIds).toEqual(['art-sv8vpwk']);
      expect((await client.listArtifacts())[0].artifactId).toBe('art-kdah59n');
    });
  });
});
