/**
 * NodeContext that executes multi-agent pipelines against live models with memoization and event streaming.
 */
import type { NodeContext } from '@google/adk';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import type { ServerContextOptions, ServerEvent } from './types.js';

export { type ServerEvent, type ServerContextOptions, type RunStore } from './types.js';

const SUMMARY_CHARS = 240;
const OUTPUT_CHARS = 4000;

const fullOutput = (value: unknown): string => {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '', null, 2);
  const clean = String(sanitizeLogValue(text)).trim();
  return clean.length > OUTPUT_CHARS ? `${clean.slice(0, OUTPUT_CHARS)}\n... (truncated)` : clean;
};

const summarize = (value: unknown): string => {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  const flat = String(sanitizeLogValue(text)).replace(/\s+/g, ' ').trim();
  return flat.length > SUMMARY_CHARS ? `${flat.slice(0, SUMMARY_CHARS)}...` : flat;
};

export function createServerContext({
  runId,
  store,
  emit,
  runAgent,
  verbose = false,
  onCheckpoint,
}: ServerContextOptions): NodeContext {
  const ctx: any = {
    runId,
    __onCheckpoint: onCheckpoint,
    state: {
      get: (key: string) => store.state.get(key),
      set: (key: string, value: unknown) => {
        store.state.set(key, value);
      },
    },
    runNode: async (target: any, input: unknown) => {
      const name: string = target?.name ?? 'UnnamedNode';

      // Workflow nodes are plain code: run the handler with this same context
      if (typeof target?.handler === 'function') {
        emit({ type: 'node', name, kind: 'node', status: 'started' });
        try {
          const output = await target.handler(ctx, input);
          emit({ type: 'node', name, kind: 'node', status: 'completed' });
          return { output };
        } catch (err: any) {
          emit({ type: 'node', name, kind: 'node', status: 'failed', summary: summarize(err?.message ?? err) });
          throw err;
        }
      }

      // Anything else is an LlmAgent: call the real model (memoized per prompt)
      const prompt = typeof input === 'string' ? input : JSON.stringify(input);
      const memoKey = `${name}\u0000${prompt}`;
      const cached = store.memo.get(memoKey);
      if (cached !== undefined) {
        emit({ type: 'thought', state: 'AWAKE', tone: 'contemplative', text: `Recalled solution from working memory cache for ${name}.` });
        emit({ type: 'node', name, kind: 'agent', status: 'completed', cached: true, summary: summarize(cached), output: fullOutput(cached) });
        return { output: cached };
      }

      emit({ type: 'thought', state: 'AWAKE', tone: 'deliberate', text: `I am focusing my cognitive cortex on ${name}...` });
      emit({ type: 'node', name, kind: 'agent', status: 'started', ...(verbose ? { prompt: fullOutput(prompt) } : {}) });
      try {
        const output = await runAgent(target, prompt, {
          onToolCall: (tool, args) => {
            emit({ type: 'thought', state: 'AWAKE', tone: 'observing', text: `Directing sensory reflex: executing ${tool} via ${name}...` });
            emit({ type: 'tool', agent: name, tool, args: summarize(args), ...(verbose ? { fullArgs: fullOutput(args) } : {}) });
          },
          onToolResult: (tool, outcome) =>
            emit({
              type: 'tool_result',
              agent: name,
              tool,
              ok: outcome.ok,
              ms: outcome.ms,
              detail: summarize(outcome.detail),
              ...(verbose ? { fullDetail: fullOutput(outcome.detail) } : {}),
            }),
          onFallback: (from, to, reason) => {
            emit({ type: 'thought', state: 'ALERT', tone: 'alert', text: `Encountered throttle on ${from} (${reason}); adapting reflex to ${to}.` });
            emit({ type: 'log', level: 'warn', component: name, message: `Limit on ${from} (${reason}); retrying on ${to}` });
          },
        });
        store.memo.set(memoKey, output);
        onCheckpoint?.();
        emit({ type: 'thought', state: 'AWAKE', tone: 'contemplative', text: `Completed cognitive turn with ${name}.` });
        emit({ type: 'node', name, kind: 'agent', status: 'completed', summary: summarize(output), output: fullOutput(output) });
        return { output };
      } catch (err: any) {
        emit({ type: 'thought', state: 'ALERT', tone: 'healing', text: `Obstacle in ${name}: ${summarize(err?.message ?? err)}. Assessing error state.` });
        emit({ type: 'node', name, kind: 'agent', status: 'failed', summary: summarize(err?.message ?? err) });
        throw err;
      }
    },
  };
  return ctx as NodeContext;
}
