/** Small pure helpers of the board: clipping text, new ids, and whether a claim is still alive. */
import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { sanitizeLogValue } from '../telemetry/log_sanitizer.js';
import { MAX_OUTPUT_CHARS } from './limits.js';

/**
 * Whether the process named in a task's claim (`host:pid:suffix`, see `BoardService.owner`) is still running. Only a process on
 * this machine can be asked; one on another machine, or a claim in any other form, is taken to be gone.
 */
export function claimantAlive(claim: string | null): boolean {
  const match = claim ? /^(.*):(\d+):[0-9a-f]{6}$/.exec(claim) : null;
  if (!match || match[1] !== hostname()) return false;
  try {
    process.kill(Number(match[2]), 0);
    return true;
  } catch (err) {
    // EPERM: it exists, but is not ours to signal
    return (err as { code?: string }).code === 'EPERM';
  }
}

export const messageOf = (err: unknown): string => (err as { message?: string })?.message ?? String(err);
export const isCancelled = (err: unknown): boolean => (err as { name?: string })?.name === 'RunCancelledError';
export const iso = (ms: number | null): string | undefined => (ms === null ? undefined : new Date(ms).toISOString());

export const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

export const clip = (text: unknown, chars: number): string => {
  const flat = String(sanitizeLogValue(typeof text === 'string' ? text : JSON.stringify(text ?? ''))).replace(/\s+/g, ' ').trim();
  return flat.length > chars ? `${flat.slice(0, chars)}...` : flat;
};

export function stringifyOutput(value: unknown): string | undefined {
  if (value == null) return undefined;
  const text = String(sanitizeLogValue(typeof value === 'string' ? value : JSON.stringify(value, null, 2)));
  return text.length > MAX_OUTPUT_CHARS ? `${text.slice(0, MAX_OUTPUT_CHARS)}\n... (truncated)` : text;
}

export const titleFrom = (description: string): string => {
  const firstLine = description.trim().split('\n')[0];
  return firstLine.length > 80 ? `${firstLine.slice(0, 77)}...` : firstLine;
};

export const newGoalId = (): string => `GOAL-${Date.now().toString(36).toUpperCase()}${randomUUID().replace(/-/g, '').slice(0, 4).toUpperCase()}`;

export const newTaskId = (): string => `TASK-${Date.now().toString(36).toUpperCase()}${randomUUID().replace(/-/g, '').slice(0, 4).toUpperCase()}`;
