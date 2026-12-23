/**
 * Shared Crash-Safe Durability Primitives for External Connectors.
 *
 * Provides domain-agnostic atomic JSON persistence, approval tombstones,
 * containment token fingerprinting, and expiry sweeping.
 *
 * STRICT BOUNDARY: Imports ONLY Node built-ins (`node:crypto`, `node:fs`, `node:path`).
 * MUST NEVER import `src/core/*`.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

let atomicSeq = 0;

/** Computes raw lowercase 64-char SHA-256 hex digest (no prefix). */
export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/**
 * Writes JSON data atomically via temp file + rename.
 * Uses a monotonic sequence suffix alongside PID + timestamp to prevent same-ms collisions.
 */
export function writeJsonAtomic(filePath: string, data: unknown): void {
  const resolved = resolve(filePath);
  const dir = dirname(resolved);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tmpPath = `${resolved}.tmp.${process.pid}.${Date.now()}.${++atomicSeq}`;
  try {
    writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
    renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup failure
    }
    throw err;
  }
}

/**
 * Reads and validates a JSON file, returning `fallback()` if missing, unreadable,
 * malformed JSON, or rejected by `validate`.
 */
export function readJsonSafe<T>(
  filePath: string,
  validate: (raw: unknown) => T | null,
  fallback: () => T
): T {
  const resolved = resolve(filePath);
  if (!existsSync(resolved)) return fallback();
  try {
    const parsed: unknown = JSON.parse(readFileSync(resolved, 'utf8'));
    const validated = validate(parsed);
    return validated !== null ? validated : fallback();
  } catch {
    return fallback();
  }
}

// ============================================================================
// Approval Tombstones, Containment Locks & State Stores
// ============================================================================

export type ApprovalTombstoneStatus = 'DENIED' | 'EXPIRED' | 'CONTAINED' | 'CONSUMED';

export interface ApprovalTombstone {
  approvalId: string;
  status: ApprovalTombstoneStatus;
  callFingerprint: string;
  recordedAt: string;
  reason?: string;
}

export interface PersistedContainmentState<TReason extends string = string> {
  contained: boolean;
  /** SHA-256 hex of the poisoned gated token so rotating to a fresh token cleanly unlocks. */
  tokenFingerprint: string;
  reason: TReason;
  containedAt: string;
}

export interface ConnectorDurableState<TPending, TContainmentReason extends string = string> {
  version: 1;
  pendingApprovals: Record<string, TPending>;
  tombstones: Record<string, ApprovalTombstone>;
  containment: PersistedContainmentState<TContainmentReason> | null;
}

export interface ConnectorStateStore<TState> {
  load(): TState;
  save(state: TState): void;
}

export function createEmptyDurableState<
  TPending,
  TContainmentReason extends string = string,
>(): ConnectorDurableState<TPending, TContainmentReason> {
  return {
    version: 1,
    pendingApprovals: {},
    tombstones: {},
    containment: null,
  };
}

export function createDurableStateValidator<
  TPending,
  TContainmentReason extends string = string,
>(): (raw: unknown) => ConnectorDurableState<TPending, TContainmentReason> | null {
  return (raw: unknown) => {
    if (!raw || typeof raw !== 'object') return null;
    const parsed = raw as Partial<ConnectorDurableState<TPending, TContainmentReason>>;
    if (parsed.version !== 1) return null;
    return {
      version: 1,
      pendingApprovals:
        parsed.pendingApprovals && typeof parsed.pendingApprovals === 'object'
          ? parsed.pendingApprovals
          : {},
      tombstones:
        parsed.tombstones && typeof parsed.tombstones === 'object' ? parsed.tombstones : {},
      containment: parsed.containment ?? null,
    };
  };
}

export class InMemoryConnectorStateStore<TState> implements ConnectorStateStore<TState> {
  private state: TState;

  constructor(initialFactory: () => TState) {
    this.state = initialFactory();
  }

  load(): TState {
    return structuredClone(this.state);
  }

  save(state: TState): void {
    this.state = structuredClone(state);
  }
}

export class JsonConnectorStateStore<TState> implements ConnectorStateStore<TState> {
  private readonly filePath: string;
  private readonly validate: (raw: unknown) => TState | null;
  private readonly fallback: () => TState;

  constructor(
    filePath: string,
    validate: (raw: unknown) => TState | null,
    fallback: () => TState
  ) {
    this.filePath = resolve(filePath);
    this.validate = validate;
    this.fallback = fallback;
  }

  load(): TState {
    return readJsonSafe(this.filePath, this.validate, this.fallback);
  }

  save(state: TState): void {
    writeJsonAtomic(this.filePath, state);
  }
}

/** Returns true when persisted containment is active and matches `sha256Hex(rawToken)`. */
export function isTokenContained(
  containment: PersistedContainmentState<string> | null | undefined,
  rawToken: string | undefined
): boolean {
  if (!containment?.contained || !rawToken) return false;
  return Boolean(containment.tokenFingerprint) && containment.tokenFingerprint === sha256Hex(rawToken);
}

/** Creates a containment record bound to `sha256Hex(rawToken)`. */
export function createContainmentState<TReason extends string>(
  rawToken: string,
  reason: TReason,
  containedAt: string
): PersistedContainmentState<TReason> {
  return {
    contained: true,
    tokenFingerprint: sha256Hex(rawToken),
    reason,
    containedAt,
  };
}

/**
 * Moves expired entries from `pending` into `tombstones` with status `'EXPIRED'`.
 * Returns `true` if one or more entries were expired.
 */
export function sweepExpiredApprovals<TPending>(
  pending: Map<string, TPending>,
  tombstones: Map<string, ApprovalTombstone>,
  nowMs: number,
  extract: (rec: TPending) => { expiresAt: string; callFingerprint: string }
): boolean {
  let changed = false;
  for (const [id, rec] of Array.from(pending.entries())) {
    const { expiresAt, callFingerprint } = extract(rec);
    if (Date.parse(expiresAt) <= nowMs) {
      pending.delete(id);
      tombstones.set(id, {
        approvalId: id,
        status: 'EXPIRED',
        callFingerprint,
        recordedAt: new Date(nowMs).toISOString(),
        reason: `Approval expired at ${expiresAt}`,
      });
      changed = true;
    }
  }
  return changed;
}
