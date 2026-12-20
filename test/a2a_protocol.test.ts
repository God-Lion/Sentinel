import { describe, it, expect } from 'vitest';
import {
  A2AMessageSchema,
  A2A_PROTOCOL_VERSION,
  MAX_HISTORY_ENTRIES,
  appendHistory,
  createContext,
  createTask,
  newTaskId,
  newTraceId,
  parseA2AMessage,
  replyFailure,
  replyPendingInput,
  replySuccess,
  traceIdOf,
  trimHistory,
  withVariables,
  type A2AHistoryEntry,
} from '../src/core/a2a/index.js';

const owner = { id: 'owner-1', roles: ['owner'], attributes: { department: 'finance' } };

describe('SERAPH A2A protocol', () => {
  describe('ids', () => {
    it('embeds the trace id in the task id and reads it back', () => {
      const trace = newTraceId();
      const task = newTaskId(trace);
      expect(trace).toMatch(/^tr_[0-9a-f]{16}$/);
      expect(task.startsWith(`${trace}:`)).toBe(true);
      expect(traceIdOf(task)).toBe(trace);
      expect(newTaskId(trace)).not.toBe(task);
    });
  });

  describe('createContext', () => {
    it('mints a trace id and fills defaults', () => {
      const ctx = createContext({ principal: owner });
      expect(ctx.trace_id).toMatch(/^tr_/);
      expect(ctx.history).toEqual([]);
      expect(ctx.variables).toEqual({});
      expect(ctx.constraints).toEqual({ classification: 'internal', forbidden_actions: [], require_approval: false });
    });

    it('keeps the history within the limits, dropping the oldest', () => {
      const history: A2AHistoryEntry[] = Array.from({ length: 30 }, (_, i) => ({ role: 'owner', content: `m${i}`, at: i }));
      const ctx = createContext({ principal: owner, history });
      expect(ctx.history).toHaveLength(MAX_HISTORY_ENTRIES);
      expect(ctx.history[0].content).toBe('m10');
      expect(ctx.history.at(-1)?.content).toBe('m29');
    });

    it('trims by characters but always keeps the newest entry', () => {
      const big = 'x'.repeat(100);
      const kept = trimHistory(
        [
          { role: 'owner', content: big, at: 1 },
          { role: 'assistant', content: big, at: 2 },
        ],
        20,
        150,
      );
      expect(kept.map((e) => e.at)).toEqual([2]);
      expect(trimHistory([{ role: 'owner', content: big, at: 1 }], 20, 10)).toHaveLength(1);
    });

    it('appends history and variables without changing the original', () => {
      const ctx = createContext({ principal: owner });
      const next = withVariables(appendHistory(ctx, { role: 'owner', content: 'hi', at: 1 }), { client: 'Acme' });
      expect(ctx.history).toHaveLength(0);
      expect(next.history).toHaveLength(1);
      expect(next.variables).toEqual({ client: 'Acme' });
    });
  });

  describe('messages', () => {
    const context = () => createContext({ principal: owner, variables: { period: '2026-03' } });

    it('builds a task with status pending that carries the context', () => {
      const ctx = context();
      const task = createTask({ sender: 'assistant', recipient: 'accounting', instruction: 'Reconcile March', context: ctx });
      expect(task.kind).toBe('task');
      expect(task.status).toBe('pending');
      expect(task.trace_id).toBe(ctx.trace_id);
      expect(traceIdOf(task.task_id)).toBe(ctx.trace_id);
      expect(task.context.variables).toEqual({ period: '2026-03' });
      expect(task.payload.target).toEqual({ mode: 'workflow' });
      expect(A2AMessageSchema.safeParse(task).success).toBe(true);
    });

    it('addresses a single agent when asked to', () => {
      const task = createTask({
        sender: 'assistant',
        recipient: 'accounting',
        instruction: 'Check the tax treatment',
        context: context(),
        target: { mode: 'agent', agent: 'tax-analyst' },
      });
      expect(task.payload.target).toEqual({ mode: 'agent', agent: 'tax-analyst' });
    });

    it('keeps the trace for a sub-task and records its parent', () => {
      const parent = createTask({ sender: 'owner', recipient: 'assistant', instruction: 'Write and illustrate a report', context: context() });
      const sub = createTask({
        sender: 'assistant',
        recipient: 'media-production',
        instruction: 'Make the visuals',
        context: parent.context,
        parent,
      });
      expect(sub.trace_id).toBe(parent.trace_id);
      expect(sub.parent_task_id).toBe(parent.task_id);
      expect(sub.task_id).not.toBe(parent.task_id);
    });

    it('replies from the recipient back to the sender on the same task', () => {
      const task = createTask({ sender: 'assistant', recipient: 'accounting', instruction: 'x', context: context() });

      const ok = replySuccess(task, { variance: 12 }, 'one variance');
      expect([ok.kind, ok.status, ok.sender, ok.recipient, ok.task_id]).toEqual(['result', 'success', 'accounting', 'assistant', task.task_id]);
      expect(ok.payload).toEqual({ output: { variance: 12 }, summary: 'one variance' });

      const ask = replyPendingInput(task, ['Which bank account?'], ['bank_account']);
      expect([ask.kind, ask.status]).toEqual(['clarification', 'pending_input']);
      expect(ask.payload.missing).toEqual(['bank_account']);

      const fail = replyFailure(task, 'unavailable', 'model overloaded', true);
      expect([fail.kind, fail.status, fail.payload.retryable]).toEqual(['error', 'failure', true]);
    });

    it('refuses a status that does not fit the kind', () => {
      const task = createTask({ sender: 'a', recipient: 'b', instruction: 'x', context: context() });
      const parsed = parseA2AMessage({ ...task, status: 'success' });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.issues.join('\n')).toMatch(/status: a task message must have status "pending"/);
    });

    it('refuses a task id from another trace, and a context from another trace', () => {
      const task = createTask({ sender: 'a', recipient: 'b', instruction: 'x', context: context() });
      const wrongTask = parseA2AMessage({ ...task, task_id: newTaskId(newTraceId()) });
      expect(wrongTask.ok).toBe(false);
      const wrongContext = parseA2AMessage({ ...task, context: { ...task.context, trace_id: newTraceId() } });
      expect(wrongContext.ok).toBe(false);
      if (!wrongContext.ok) expect(wrongContext.issues.join('\n')).toMatch(/context\.trace_id/);
    });
  });

  describe('parseA2AMessage', () => {
    it('reads a JSON string', () => {
      const task = createTask({ sender: 'a', recipient: 'b', instruction: 'x', context: createContext({ principal: owner }) });
      const parsed = parseA2AMessage(JSON.stringify(task));
      expect(parsed.ok).toBe(true);
    });

    it('reports invalid JSON instead of throwing', () => {
      const parsed = parseA2AMessage('{"sender": ');
      expect(parsed).toMatchObject({ ok: false });
      if (!parsed.ok) expect(parsed.issues[0]).toMatch(/not valid JSON/);
    });

    it('lists what is wrong in terms the sender can act on', () => {
      const parsed = parseA2AMessage({ kind: 'task', sender: 'a' });
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) {
        const text = parsed.issues.join('\n');
        expect(text).toMatch(/recipient/);
        expect(text).toMatch(/task_id/);
        expect(text).toMatch(/payload/);
      }
    });

    it('refuses an unknown kind and an empty instruction', () => {
      const task = createTask({ sender: 'a', recipient: 'b', instruction: 'x', context: createContext({ principal: owner }) });
      expect(parseA2AMessage({ ...task, kind: 'shout' }).ok).toBe(false);
      expect(parseA2AMessage({ ...task, payload: { ...task.payload, instruction: '' } }).ok).toBe(false);
    });

    it('stamps the protocol version on what it builds, and refuses an unversioned message instead of reading it as v1', () => {
      const task = createTask({ sender: 'a', recipient: 'b', instruction: 'x', context: createContext({ principal: owner }) });
      expect(task.version).toBe(A2A_PROTOCOL_VERSION);

      const { version: _version, ...unversioned } = task;
      const parsed = parseA2AMessage(unversioned);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.issues.join('\n')).toMatch(/version/);
    });

    it('refuses unknown fields instead of silently stripping them', () => {
      const task = createTask({ sender: 'a', recipient: 'b', instruction: 'x', context: createContext({ principal: owner }) });
      expect(parseA2AMessage({ ...task, sneaky: true }).ok).toBe(false);
      expect(parseA2AMessage({ ...task, context: { ...task.context, sneaky: true } }).ok).toBe(false);
      expect(parseA2AMessage({ ...task, payload: { ...task.payload, sneaky: true } }).ok).toBe(false);
    });
  });
});
