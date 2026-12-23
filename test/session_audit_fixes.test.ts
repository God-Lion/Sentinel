import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

vi.mock('@google/adk', () => ({
  BaseLlm: class {},
  BasePlugin: class {},
  FunctionTool: class {
    execute(): unknown {
      return undefined;
    }
  },
  LlmAgent: class {},
  InMemoryRunner: class {},
}));

vi.mock('../src/core/channels/execution_commands.js', () => ({
  getRecentThreadTask: () => undefined,
}));

import {
  isTaskOutcomeQuery,
  isBacklogBriefingQuery,
  readTaskOutcomeBrief,
  readBacklogBrief,
} from '../src/core/channels/grounded_answers.js';
import { isStateLookup } from '../src/core/channels/data_first.js';
import { classifyReflex } from '../src/core/channels/reflex.js';
import { guardUnbackedExecutionClaim } from '../src/core/channels/reply_pipeline.js';
import { pruneMessagesForContext } from '../src/core/utils/deepseek_llm.js';
import type { BoardTask } from '../src/core/board/types.js';

const makeTask = (overrides: Partial<BoardTask>): BoardTask => ({
  id: 'TASK-TEST01',
  app: 'godlion',
  title: 'Ideation proposals 2026-12-18',
  description: 'Evaluate ideation proposals and draft an architecture specification for the top candidate.',
  highImpact: false,
  targetDirectory: 'src/core',
  budgetUsd: 5,
  status: 'running',
  origin: 'agent',
  note: '',
  createdAt: '2026-12-18T08:00:00.000Z',
  updatedAt: '2026-12-18T08:15:00.000Z',
  totalTokens: 0,
  costUsd: 0,
  ...overrides,
});

const makeBoard = (tasks: BoardTask[]) => ({
  get: (id: string) => {
    const found = tasks.find((t) => t.id === id);
    if (!found) throw new Error(`Not found: ${id}`);
    return found;
  },
  snapshot: () => ({ tasks, goals: [], revision: 1 }),
});

describe('2026-12-18 session audit regression fixes', () => {
  it('routes present-tense "what is running about / what is it about" follow-ups away from generic status dumps', () => {
    const queries = [
      'what is running about?',
      'what is it about?',
      'about what?',
      "so tell me what it's about",
    ];
    for (const q of queries) {
      expect(isTaskOutcomeQuery(q)).toBe(true);
      expect(isStateLookup(q, ['active'])).toBe(false);
      expect(classifyReflex(q)).toEqual({ intent: 'chat', via: 'rules' });
    }
  });

  it('includes the running task description and target directory in readTaskOutcomeBrief', () => {
    const running = makeTask({
      id: 'TASK-RUN123',
      status: 'running',
      title: 'Ideation proposals 2026-12-18',
      description: 'Draft concrete, single-concern engineering proposals for the board queue.',
      targetDirectory: 'src/core/channels',
    });
    const brief = readTaskOutcomeBrief({
      text: 'what is running about?',
      board: makeBoard([running]) as any,
    });
    expect(brief.markdown).toContain('TASK-RUN123');
    expect(brief.markdown).toContain('Draft concrete, single-concern engineering proposals');
    expect(brief.markdown).toContain('src/core/channels');
  });

  it('routes backlog briefing requests to readBacklogBrief and never truncates on full/factual requests', () => {
    const longDesc =
      'Proposal 1 full specification: ' +
      'Verify every module path in src/core/memory/mnemory before modifying tsconfig.json. '.repeat(6);
    const board = makeBoard([
      makeTask({ id: 'TASK-B1', status: 'backlog', title: 'Proposal 1: Reconcile memory paths', description: longDesc }),
      makeTask({ id: 'TASK-B2', status: 'backlog', title: 'Proposal 2: Harden voice turn-taking', description: 'Raise barge-in confirmation threshold.' }),
      makeTask({ id: 'TASK-T1', status: 'todo', title: 'Queued item', description: 'Ready for team pickup.' }),
    ]);

    expect(isBacklogBriefingQuery('Give me a full factual backlog briefing')).toBe(true);
    expect(isBacklogBriefingQuery("what's in the backlog?")).toBe(true);
    expect(isStateLookup("what's in the backlog?", ['queue'])).toBe(false);

    const res = readBacklogBrief({
      text: 'Give me a full factual backlog briefing',
      board: board as any,
    });
    expect(res.markdown).toContain('TASK-B1');
    expect(res.markdown).toContain('TASK-B2');
    expect(res.markdown).toContain('TASK-T1');
    expect(res.markdown).toContain(longDesc.trim());
    expect(res.markdown).not.toContain('…');
  });

  it('reconciles OLLAMA_KV_CACHE_TYPE to q8_0 across Colab setup and update scripts', () => {
    const setupSh = readFileSync(join(process.cwd(), 'deploy', 'colab', 'setup.sh'), 'utf8');
    const updateSh = readFileSync(join(process.cwd(), 'deploy', 'colab', 'update.sh'), 'utf8');
    expect(setupSh).toContain('OLLAMA_KV_CACHE_TYPE=q8_0');
    expect(updateSh).toContain('ensure_env_default OLLAMA_KV_CACHE_TYPE q8_0');
    expect(updateSh).not.toContain('ensure_env_default OLLAMA_KV_CACHE_TYPE q4_0');
    expect(updateSh).toContain('OLLAMA_KV_VAL="${OLLAMA_KV_VAL:-q8_0}"');
    expect(updateSh).not.toContain('OLLAMA_KV_VAL="${OLLAMA_KV_VAL:-q4_0}"');
    expect(updateSh).toContain('ensure_env_default VOICE_BARGE_CONFIRM_MS 850');
  });

  it('guards against unbacked future-tense queue/filter commitments and cache reuse on full-briefing requests', () => {
    const claimed = 'I will filter the proposals and move high-impact tasks into the active queue.';
    const guarded = guardUnbackedExecutionClaim(claimed, makeBoard([]) as any);
    expect(guarded).toContain('No board task or workflow run was actually queued or started');

    const pipelineSrc = readFileSync(join(process.cwd(), 'src', 'core', 'channels', 'reply_pipeline.ts'), 'utf8');
    expect(pipelineSrc).toContain('BYPASS_CACHE_REGEX');
  });

  it('clamps oversized tool_calls payloads during emergency local context compaction', () => {
    const hugeArgs = JSON.stringify({ content: 'x'.repeat(20_000) });
    const msgs = [
      { role: 'system', content: 'You are an architect.' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'mnemory_store_artifact', arguments: hugeArgs } }],
      },
      { role: 'user', content: 'Continue.' },
    ];
    const pruned = pruneMessagesForContext(msgs, 1200);
    const serialized = JSON.stringify(pruned);
    expect(serialized.length).toBeLessThan(2000);
  });
});
