/**
 * Structured Error Telemetry for Mnemory Storage & Maintenance.
 *
 * Replaces silent empty `catch {}` blocks across `mnemory/` with bounded,
 * per-component error counters so SQLite/vector/session corruption surfaces
 * in `fsck.ts` and `/api/health` instead of disappearing silently.
 */

export interface MnemoryStorageErrorRecord {
  component: string;
  operation: string;
  message: string;
  at: number;
}

const MAX_RECENT_ERRORS = 25;
const countsByKey = new Map<string, number>();
const recentErrors: MnemoryStorageErrorRecord[] = [];

export function recordMnemoryStorageError(component: string, operation: string, err: unknown): void {
  const key = `${component}:${operation}`;
  countsByKey.set(key, (countsByKey.get(key) ?? 0) + 1);
  const message = err instanceof Error ? err.message : String(err ?? 'unknown error');
  recentErrors.push({ component, operation, message: message.slice(0, 240), at: Date.now() });
  while (recentErrors.length > MAX_RECENT_ERRORS) recentErrors.shift();
}

export function getMnemoryStorageErrorStats(): {
  total: number;
  byComponent: Record<string, number>;
  recent: MnemoryStorageErrorRecord[];
} {
  let total = 0;
  const byComponent: Record<string, number> = {};
  for (const [k, v] of countsByKey) {
    byComponent[k] = v;
    total += v;
  }
  return { total, byComponent, recent: [...recentErrors] };
}

export function resetMnemoryStorageErrors(): void {
  countsByKey.clear();
  recentErrors.length = 0;
}
