import { FunctionTool } from '@google/adk';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { makeCallableTool } from '../src/core/runtime/tool_wrap.js';
import { repairAndValidateToolInput } from '../src/core/runtime/tool_validation.js';
import { resetRunGuards } from '../src/core/runtime/run_guards.js';

describe('Phase 3 — Strict Tool Validation, Single-Shot Repair & Loop Circuit Breaker', () => {
  beforeEach(() => {
    resetRunGuards();
  });

  describe('repairAndValidateToolInput', () => {
    it('repairs write_workspace_file alias keys (path / file_path / body) in a single shot', () => {
      const res = repairAndValidateToolInput('write_workspace_file', {
        file_path: '  src/example.ts ',
        body: 'export const x = 1;\n',
      });
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.repaired).toBe(true);
        expect(res.data).toEqual({
          filePath: 'src/example.ts',
          content: 'export const x = 1;\n',
        });
      }
    });

    it('repairs fenced / truncated JSON string payloads for write_workspace_file', () => {
      const raw = '```json\n{"path": "src/a.ts", "content": "console.log(1);"\n```';
      const res = repairAndValidateToolInput('write_workspace_file', raw);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.repaired).toBe(true);
        expect(res.data).toEqual({ filePath: 'src/a.ts', content: 'console.log(1);' });
      }
    });

    it('rejects write_workspace_file when filePath is missing or empty', () => {
      const res = repairAndValidateToolInput('write_workspace_file', {
        content: 'const a = 1;',
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.repairedAttempted).toBe(true);
        expect(res.errors.join(' ')).toMatch(/filePath/i);
      }
    });

    it('rejects write_workspace_file when content is missing (truncated JSON)', () => {
      const res = repairAndValidateToolInput('write_workspace_file', {
        filePath: 'src/broken.ts',
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.errors.join(' ')).toMatch(/content/i);
      }
    });

    it('coerces stringified scalar arguments against a Zod schema in one pass', () => {
      const schema = z.object({
        limit: z.number(),
        dryRun: z.boolean(),
      });
      const res = repairAndValidateToolInput('custom_tool', { limit: '10', dryRun: 'true' }, schema);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.repaired).toBe(true);
        expect(res.data).toEqual({ limit: 10, dryRun: true });
      }
    });
  });

  describe('makeCallableTool validation circuit breaker', () => {
    it('blocks execution on malformed write_workspace_file calls and trips breaker after 2 failures', async () => {
      const executeSpy = vi.fn(async (input: any) => ({ status: 'SUCCESS', filePath: input.filePath }));
      const tool = makeCallableTool(
        new FunctionTool({
          name: 'write_workspace_file',
          description: 'test write',
          parameters: z.object({
            filePath: z.string(),
            content: z.string(),
          }),
          execute: executeSpy,
        })
      );

      // 1st malformed call (truncated JSON / missing filePath)
      const first = await tool({ content: 'partial 1' });
      expect(first.status).toBe('ERROR');
      expect(first.validationFailed).toBe(true);
      expect(first.circuitTripped).toBe(false);
      expect(executeSpy).not.toHaveBeenCalled();

      // 2nd malformed call (different truncated content, still invalid) -> trips hard circuit breaker!
      const second = await tool({ content: 'partial 2' });
      expect(second.status).toBe('BLOCKED');
      expect(second.validationFailed).toBe(true);
      expect(second.circuitTripped).toBe(true);
      expect(second.failoverRecommended).toBe(true);
      expect(second.error).toMatch(/VALIDATION CIRCUIT BREAKER/i);
      expect(executeSpy).not.toHaveBeenCalled();

      // 3rd call is immediately blocked by checkToolLoopBreaker before validation/execution
      const third = await tool({ filePath: 'src/ok.ts', content: 'ok' });
      expect(third.status).toBe('BLOCKED');
      expect(third.error).toMatch(/VALIDATION CIRCUIT BREAKER/i);
      expect(executeSpy).not.toHaveBeenCalled();
    });

    it('repairs recoverable alias call and resets validation failure count on success', async () => {
      const executeSpy = vi.fn(async (input: any) => ({ status: 'SUCCESS', filePath: input.filePath }));
      const tool = makeCallableTool(
        new FunctionTool({
          name: 'write_workspace_file',
          description: 'test write',
          parameters: z.object({
            filePath: z.string(),
            content: z.string(),
          }),
          execute: executeSpy,
        })
      );

      // 1st call fails validation
      const failed = await tool({ content: 'no path' });
      expect(failed.status).toBe('ERROR');

      // 2nd call uses alias `path` + `code` -> single-shot repair succeeds and executes!
      const repaired = await tool({ path: 'src/fixed.ts', code: 'export const ok = true;' });
      expect(repaired).toEqual({ status: 'SUCCESS', filePath: 'src/fixed.ts' });
      expect(executeSpy).toHaveBeenCalledTimes(1);
      expect(executeSpy).toHaveBeenCalledWith({
        filePath: 'src/fixed.ts',
        content: 'export const ok = true;',
      });

      // Because the valid call reset the counter, one subsequent failure does not immediately trip the breaker
      const failedAgain = await tool({ content: 'no path again' });
      expect(failedAgain.status).toBe('ERROR');
      expect(failedAgain.circuitTripped).toBe(false);
    });
  });
});
