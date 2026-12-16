/** What a request may say: each reads one field of a request body and refuses what is not usable, with a 400. */
import { ServiceError } from '../server/initiative_service.js';
import { MAX_GOAL_TEXT_CHARS, MAX_GOAL_BUDGET_USD, MAX_GOAL_ROUNDS } from './limits.js';

export function goalTextOf(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new ServiceError(400, `${field} must be a string`);
  if (raw.length > MAX_GOAL_TEXT_CHARS) throw new ServiceError(400, `${field} is longer than ${MAX_GOAL_TEXT_CHARS} characters`);
  return raw.trim() || undefined;
}

export function goalBudgetOf(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0 || raw > MAX_GOAL_BUDGET_USD) throw new ServiceError(400, `budgetUsd must be a number above 0 and at most ${MAX_GOAL_BUDGET_USD}`);
  return raw;
}

export function goalRoundsOf(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1 || raw > MAX_GOAL_ROUNDS) throw new ServiceError(400, `maxRounds must be a whole number from 1 to ${MAX_GOAL_ROUNDS}`);
  return raw;
}

export function openStatusOf(raw: unknown): 'backlog' | 'todo' {
  if (raw !== 'backlog' && raw !== 'todo') throw new ServiceError(400, "status must be 'backlog' or 'todo'");
  return raw;
}

export function priorityOf(raw: unknown): number {
  if (raw === undefined) return 1;
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0 || raw > 2) throw new ServiceError(400, 'priority must be 0 (low), 1 (normal) or 2 (high)');
  return raw;
}

export function budgetOf(raw: unknown): number {
  if (raw === undefined) return 25000;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) throw new ServiceError(400, 'budgetUsd must be a number of 0 or more');
  return raw;
}

export function textOf(raw: unknown, field: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined;
  if (typeof raw !== 'string') throw new ServiceError(400, `${field} must be a string`);
  return raw.trim() || undefined;
}

export function listOf(raw: unknown, field: string): string[] | null {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== 'string')) throw new ServiceError(400, `${field} must be a list of strings`);
  const list = [...new Set(raw as string[])];
  return list.length > 0 ? list : null;
}

/** A dollar limit for a run resumed at the gate, from a decision's `maxCostUsd`. It can only make the run stop sooner, so any caller may ask for one. */
export function costLimitOf(raw: unknown, flatUsdPerMTok: number): { costLimit?: { usd: number; flatUsdPerMTok: number } } {
  return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? { costLimit: { usd: raw, flatUsdPerMTok } } : {};
}
