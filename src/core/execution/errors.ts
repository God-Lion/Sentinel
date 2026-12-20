/**
 * Core execution and operational errors and run-limit helpers.
 */
import type { RollbackReport } from '../pipelines/index.js';
import type { ServerEvent } from './types.js';

export type ServiceErrorCode =
  | 'BAD_REQUEST'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'UNPROCESSABLE_ENTITY'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR'
  | 'BAD_GATEWAY'
  | 'SERVICE_UNAVAILABLE';

export interface ServiceErrorOptions {
  code?: ServiceErrorCode;
  details?: Record<string, unknown>;
  retryable?: boolean;
  cause?: unknown;
}

export function defaultServiceErrorCode(status: number): ServiceErrorCode {
  switch (status) {
    case 400: return 'BAD_REQUEST';
    case 401: return 'UNAUTHORIZED';
    case 403: return 'FORBIDDEN';
    case 404: return 'NOT_FOUND';
    case 409: return 'CONFLICT';
    case 413: return 'PAYLOAD_TOO_LARGE';
    case 422: return 'UNPROCESSABLE_ENTITY';
    case 429: return 'RATE_LIMITED';
    case 502: return 'BAD_GATEWAY';
    case 503: return 'SERVICE_UNAVAILABLE';
    default: return status >= 500 ? 'INTERNAL_ERROR' : 'BAD_REQUEST';
  }
}

export class ServiceError extends Error {
  public readonly code: ServiceErrorCode;
  public readonly details?: Record<string, unknown>;
  public readonly retryable: boolean;

  constructor(
    public readonly status: number,
    message: string,
    options?: ServiceErrorOptions
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'ServiceError';
    this.code = options?.code ?? defaultServiceErrorCode(status);
    this.details = options?.details;
    this.retryable = options?.retryable ?? (status === 429 || status >= 500);
  }

  toJSON(): { error: string; code: ServiceErrorCode; status: number; retryable: boolean; details?: Record<string, unknown> } {
    return {
      error: this.message,
      code: this.code,
      status: this.status,
      retryable: this.retryable,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function isServiceError(err: unknown): err is ServiceError {
  return err instanceof ServiceError;
}

export function toServiceError(err: unknown, fallbackStatus = 500): ServiceError {
  if (err instanceof ServiceError) return err;
  const message = err instanceof Error ? err.message : String(err);
  return new ServiceError(fallbackStatus, message, { cause: err });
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
