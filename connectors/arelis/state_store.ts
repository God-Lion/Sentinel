import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { ArelisApprovalAccepted202, ArelisStagingAttestations } from './schemas.js';

export type ApprovalTombstoneStatus = 'DENIED' | 'EXPIRED' | 'CONTAINED' | 'CONSUMED';

export interface PersistedApprovalRecord {
  approval: ArelisApprovalAccepted202;
  toolName: string;
  args: Record<string, unknown>;
  tier: 'tier-2' | 'tier-3';
  reversible: boolean;
  attestations?: ArelisStagingAttestations;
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
  tokenFingerprint: string;
  reason: 'MANUAL_CONTAINMENT' | 'REMOTE_CONTAINMENT' | 'DENIAL_THRESHOLD_EXCEEDED';
  containedAt: string;
}

export interface ArelisDurableState {
  version: 1;
  pendingApprovals: Record<string, PersistedApprovalRecord>;
  tombstones: Record<string, ApprovalTombstone>;
  containment: PersistedContainmentState | null;
}

export interface ArelisStateStore {
  load(): ArelisDurableState;
  save(state: ArelisDurableState): void;
}

export function createEmptyArelisState(): ArelisDurableState {
  return { version: 1, pendingApprovals: {}, tombstones: {}, containment: null };
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export class InMemoryArelisStateStore implements ArelisStateStore {
  private state: ArelisDurableState = createEmptyArelisState();
  load(): ArelisDurableState { return structuredClone(this.state); }
  save(state: ArelisDurableState): void { this.state = structuredClone(state); }
}

export class JsonArelisStateStore implements ArelisStateStore {
  private readonly filePath: string;
  constructor(filePath: string) { this.filePath = resolve(filePath); }
  load(): ArelisDurableState {
    if (!existsSync(this.filePath)) return createEmptyArelisState();
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<ArelisDurableState>;
      if (parsed?.version === 1) {
        return {
          version: 1,
          pendingApprovals: parsed.pendingApprovals ?? {},
          tombstones: parsed.tombstones ?? {},
          containment: parsed.containment ?? null,
        };
      }
    } catch { /* fail safe */ }
    return createEmptyArelisState();
  }
  save(state: ArelisDurableState): void {
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp.${process.pid}.${Date.now()}`;
    try {
      writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', 'utf8');
      renameSync(tmp, this.filePath);
    } catch (err) {
      try { if (existsSync(tmp)) rmSync(tmp, { force: true }); } catch { /* ignore */ }
      throw err;
    }
  }
}