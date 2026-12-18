import { describe, it, expect, afterEach } from 'vitest';
import { selectReasoningEffort } from '../src/core/channels/chat_prompt.js';
import { pruneMessagesForContext } from '../src/core/utils/deepseek_llm.js';
import { localTargetForRole } from '../src/core/models/router.js';
import { slmSchedulerSettings } from '../src/core/models/slm_lanes.js';
import { askStructured } from '../src/core/pipelines/structured.js';
import { z } from 'zod';

describe('Wave 2 inference, KV-cache & voice tuning', () => {
  const savedEnv = { ...process.env };
  afterEach(() => {
    process.env = { ...savedEnv };
  });

  it('never leaks explicit chat thinking mode into voice turns', () => {
    expect(selectReasoningEffort('design a system architecture', { voice: true, env: { PIPELINE_CHAT_THINKING: 'medium' } })).toBe('none');
    expect(selectReasoningEffort('design a system architecture', { voice: true, env: { PIPELINE_CHAT_THINKING: 'low' } })).toBe('none');
    expect(selectReasoningEffort('design a system architecture', { voice: false, env: { PIPELINE_CHAT_THINKING: 'medium' } })).toBe('medium');
    expect(selectReasoningEffort('design a system architecture', { voice: true, env: { PIPELINE_VOICE_THINKING: 'low' } })).toBe('low');
  });

  it('preserves messages[0] system prefix during stage-1 context pruning', () => {
    const sys = 'S'.repeat(7000);
    const mid = 'M'.repeat(7000);
    const usr = 'U'.repeat(500);
    const pruned = pruneMessagesForContext(
      [
        { role: 'system', content: sys },
        { role: 'user', content: mid },
        { role: 'user', content: usr },
      ],
      10000
    );
    expect(pruned[0].content).toBe(sys);
    expect(pruned[1].content.length).toBeLessThan(mid.length);
  });

  it('routes TriageAgent, WorkspaceAnalystAgent, and TaskPlannerAgent to SECONDARY_SLM_MODEL', () => {
    process.env.PRIMARY_SLM_MODEL = 'gemma4:12b';
    process.env.SECONDARY_SLM_MODEL = 'qwen3:8b';
    process.env.PRIMARY_SLM_BASE_URL = 'http://127.0.0.1:11434/v1';
    process.env.SECONDARY_SLM_BASE_URL = 'http://127.0.0.1:11434/v1';

    expect(localTargetForRole('TriageAgent').model).toBe('qwen3:8b');
    expect(localTargetForRole('WorkspaceAnalystAgent').model).toBe('qwen3:8b');
    expect(localTargetForRole('TaskPlannerAgent').model).toBe('qwen3:8b');
    expect(localTargetForRole('SoftwareEngineerAgent').model).toBe('gemma4:12b');
    expect(localTargetForRole('SystemArchitectAgent').model).toBe('gemma4:12b');
  });

  it('scales sharedSlots for dual-model Ollama instances', () => {
    const settings = slmSchedulerSettings({
      PRIMARY_SLM_BASE_URL: 'http://127.0.0.1:11434/v1',
      SECONDARY_SLM_BASE_URL: 'http://127.0.0.1:11434/v1',
      PRIMARY_SLM_MODEL: 'gemma4:12b',
      SECONDARY_SLM_MODEL: 'qwen3:8b',
      OLLAMA_NUM_PARALLEL: '2',
      OLLAMA_MAX_LOADED_MODELS: '2',
    });
    expect(settings.sharedSlots).toBe(4);
  });

  it('bounds repair prompt size in askStructured when original prompt and rejected reply are huge', async () => {
    const seen: string[] = [];
    const schema = {
      jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] },
      check: (v: unknown) => {
        const parsed = z.object({ ok: z.boolean() }).safeParse(v);
        return parsed.success ? { ok: true as const, value: parsed.data } : { ok: false as const, issues: ['invalid'] };
      },
    };
    const hugePrompt = 'P'.repeat(12_000);
    const hugeBadReply = 'X'.repeat(10_000);
    const out = await askStructured(
      hugePrompt,
      schema,
      {
        ask: async (p) => {
          seen.push(p);
          return seen.length === 1 ? hugeBadReply : '{"ok":true}';
        },
      },
      'test'
    );
    expect(out).toEqual({ ok: true });
    expect(seen).toHaveLength(2);
    expect(seen[1].length).toBeLessThan(10_000);
  });
});
