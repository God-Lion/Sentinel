/**
 * Crash-Safe State Store for Serafort Connector Durability.
 *
 * Persists:
 * - In-flight `202` approval suspensions (survives restarts / tunnel drops)
 * - Terminal approval tombstones (`DENIED | EXPIRED | CONTAINED | CONSUMED`)
 * - Containment lock bound to `sha256(gated.token)` so restarts cannot hammer 401/403
 *
 * Uses atomic temp-file + rename writes to prevent partial JSON corruption.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { ApprovalAccepted202, BlastRadiusRef, ContainmentEvent } from './schemas.js';

export type ApprovalTombstoneStatus = 'DENIED' | 'EXPIRED' | 'CONTAINED' | 'CONSUMED';

export interface PersistedApprovalRecord {
  approval: ApprovalAccepted202;
  toolName: string;
  args: Record<string, unknown>;
  tier: 'tier-2' | 'tier-3';
  reversible: boolean;
  blastRadiusRef?: BlastRadiusRef;
}

export interface ApprovalTombstone {
  approvalId: string;
  status: ApprovalTombstoneStatus;
  callFingerprint: string;
  recordedAt: string;
  reason?: string;
}

export interface PersistedContainmentState {
  contained: boolean;
  /** SHA-256 hex of the poisoned gated token so rotating to a fresh token cleanly unlocks. */
  tokenFingerprint: string;
  reason: ContainmentEvent['reason'] | 'REMOTE_CONTAINMENT';
  containedAt: string;
}

export interface SerafortDurableState {
  version: 1;
  pendingApprovals: Record<string, PersistedApprovalRecord>;
  tombstones: Record<string, ApprovalTombstone>;
  containment: PersistedContainmentState | null;
}

export interface SerafortStateStore {
  load(): SerafortDurableState;
  save(state: SerafortDurableState): void;
}

export function createEmptySerafortState(): SerafortDurableState {
  return {
    version: 1,
    pendingApprovals: {},
    tombstones: {},
    containment: null,
  };
}

export class InMemorySerafortStateStore implements SerafortStateStore {
  private state: SerafortDurableState = createEmptySerafortState();

  load(): SerafortDurableState {
    return structuredClone(this.state);
  }

  save(state: SerafortDurableState): void {
    this.state = structuredClone(state);
  }
}

export class JsonSerafortStateStore implements SerafortStateStore {
  private readonly filePath: string;

  constructor(filePath: string) {
    this.filePath = resolve(filePath);
  }

  load(): SerafortDurableState {
    if (!existsSync(this.filePath)) return createEmptySerafortState();
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<SerafortDurableState>;
      if (parsed && parsed.version === 1) {
        return {
          version: 1,
          pendingApprovals: parsed.pendingApprovals ?? {},
          tombstones: parsed.tombstones ?? {},
          containment: parsed.containment ?? null,
        };
      }
    } catch {
      // Fail safe with empty state if file is unreadable/corrupt
    }
    return createEmptySerafortState();
  }

  save(state: SerafortDurableState): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmpPath = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    try {
      writeFileSync(tmpPath, JSON.stringify(state, null, 2) + '\n', 'utf8');
      renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) rmSync(tmpPath, { force: true });
      } catch {
        // Ignore cleanup failure
      }
      throw err;
    }
  }
}
