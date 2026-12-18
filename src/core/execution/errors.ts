/**
 * Core execution and operational errors and run-limit helpers.
 */
import type { RollbackReport } from '../pipelines/index.js';
import type { ServerEvent } from './types.js';

export class ServiceError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
    this.name = 'ServiceError';
  }
}

export const DEFAULT_RUN_MAX_TOKENS = 60_000_000;

export function runTokenLimit(env: NodeJS.ProcessEnv = process.env): number | undefined {
  const raw = env.PIPELINE_RUN_MAX_TOKENS?.trim();
  if (!raw) return DEFAULT_RUN_MAX_TOKENS;
  if (/^(off|0|false|no)$/i.test(raw)) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : DEFAULT_RUN_MAX_TOKENS;
}

export class TokenBudgetExceededError extends Error {
  override readonly name = 'TokenBudgetExceededError';
  constructor(
    readonly limit: number,
    readonly used: number
  ) {
    super(`Token budget exceeded: this run used ${(used / 1e6).toFixed(1)}M tokens, over its limit of ${(limit / 1e6).toFixed(1)}M (PIPELINE_RUN_MAX_TOKENS). It was stopped to avoid spending more.`);
  }
}

export class CostCapExceededError extends Error {
  override readonly name = 'CostCapExceededError';
  constructor(
    readonly limitUsd: number,
    readonly usedUsd: number
  ) {
    super(`Cost cap reached: this run cost $${usedUsd.toFixed(2)}, over the $${limitUsd.toFixed(2)} the standing permission allowed. It was stopped to avoid spending more.`);
  }
}

export class EnvironmentBlockedError extends Error {
  override readonly name = 'EnvironmentBlockedError';
  constructor(message: string) {
    super(message);
  }
}

const ROLLBACK_FILES_SHOWN = 8;

export function describeRollback(rollback: RollbackReport): ServerEvent {
  const shown = rollback.files.slice(0, ROLLBACK_FILES_SHOWN).join(', ');
  const more = rollback.files.length > ROLLBACK_FILES_SHOWN ? `, +${rollback.files.length - ROLLBACK_FILES_SHOWN} more` : '';
  if (rollback.failure) {
    return {
      type: 'log',
      level: 'error',
      component: 'Rollback',
      message: `ROLLBACK FAILED, the workspace may be dirty: ${rollback.failure}${rollback.files.length ? ` (changed: ${shown}${more})` : ''}`,
    };
  }
  return {
    type: 'log',
    level: rollback.files.length ? 'warn' : 'info',
    component: 'Rollback',
    message: rollback.files.length
      ? `reverted ${rollback.files.length} file(s): ${shown}${more}`
      : 'nothing to revert, the run had not changed any files',
  };
}
