/**
 * The life of a profile as the assistant sees it: a small state machine per profile, so compute is spent only on profiles that have work.
 *
 *   uninitialized  not built (or released): the next task builds it
 *   idle           built, nothing running
 *   busy           at least one task running
 *   suspended      held by the operator: it accepts no task until resumed
 *   terminated     retired by the operator: it accepts no task until reactivated
 *
 *   uninitialized -> busy        a task arrives and the profile is built (hydration: its archived state is loaded)
 *   idle          -> busy        a task arrives
 *   busy          -> idle        the last task ends (its idle clock starts)
 *   idle          -> uninitialized   it has been idle for `idleAfterMs` and nothing holds it: its state is archived and it is released
 *   any live state -> suspended / terminated   the operator's call; resume brings a suspended profile back, reactivate a terminated one
 *
 * Releasing is not the same as terminating: a released profile is still routable, it is just not in memory. Whatever it was in the
 * middle of is untouched: a profile is only released when it holds no run and no pending decision (`release` returns false otherwise).
 */
import type { AuditSink } from './audit.js';
import type { ProfileArchive } from './task_ledger.js';

export type AgentState = 'uninitialized' | 'idle' | 'busy' | 'suspended' | 'terminated';

const TRANSITIONS: Record<AgentState, readonly AgentState[]> = {
  uninitialized: ['busy', 'idle', 'suspended', 'terminated'],
  idle: ['busy', 'uninitialized', 'suspended', 'terminated'],
  busy: ['idle', 'suspended', 'terminated'],
  suspended: ['idle', 'busy', 'uninitialized', 'terminated'],
  terminated: ['uninitialized'],
};

export interface ArchiveStore {
  archiveProfile(profile: string, archive: ProfileArchive): void;
  archiveOf(profile: string): ProfileArchive | undefined;
}

export interface LifecycleOptions {
  /** Frees the profile's resources. Returns false when it cannot be released now (it holds a run or a pending decision). */
  release?: (profile: string) => boolean;
  /** How long a profile stays built with nothing to do. Default 10 minutes. */
  idleAfterMs?: number;
  archive?: ArchiveStore;
  audit?: AuditSink;
  now?: () => number;
}

interface Slot {
  state: AgentState;
  active: number;
  idleSince: number;
  archive: ProfileArchive;
}

export class InvalidTransition extends Error {
  constructor(
    readonly profile: string,
    readonly from: AgentState,
    readonly to: AgentState,
  ) {
    super(`${profile}: cannot go from ${from} to ${to}`);
  }
}

export interface ProfileLifecycleView {
  profile: string;
  state: AgentState;
  active: number;
  idleForMs?: number;
  archive: ProfileArchive;
}

export class LifecycleManager {
  private readonly slots = new Map<string, Slot>();
  private readonly idleAfterMs: number;
  private readonly now: () => number;

  constructor(private readonly options: LifecycleOptions = {}) {
    this.idleAfterMs = options.idleAfterMs ?? 10 * 60_000;
    this.now = options.now ?? Date.now;
  }

  private slot(profile: string): Slot {
    let slot = this.slots.get(profile);
    if (!slot) {
      const archive = this.options.archive?.archiveOf(profile) ?? { tasks_completed: 0, tasks_failed: 0, last_used_at: 0 };
      this.slots.set(profile, (slot = { state: 'uninitialized', active: 0, idleSince: 0, archive }));
    }
    return slot;
  }

  private go(profile: string, slot: Slot, to: AgentState, reason?: string): void {
    if (slot.state === to) return;
    if (!TRANSITIONS[slot.state].includes(to)) throw new InvalidTransition(profile, slot.state, to);
    this.options.audit?.record({ trace_id: `lifecycle:${profile}`, kind: 'lifecycle', actor: 'assistant', target: profile, reason, detail: { from: slot.state, to } });
    slot.state = to;
    if (to === 'idle') slot.idleSince = this.now();
  }

  state(profile: string): AgentState {
    return this.slot(profile).state;
  }

  /** Whether the profile may be given a task now, and why not. */
  canAccept(profile: string): { ok: true } | { ok: false; reason: string } {
    const { state } = this.slot(profile);
    if (state === 'suspended') return { ok: false, reason: `${profile} is suspended by the operator.` };
    if (state === 'terminated') return { ok: false, reason: `${profile} has been retired by the operator.` };
    return { ok: true };
  }

  /** A task starts: the profile is busy (built first, if it was not). */
  begin(profile: string): { ok: true; hydrated: boolean; archive: ProfileArchive } | { ok: false; reason: string } {
    const accept = this.canAccept(profile);
    if (!accept.ok) return accept;
    const slot = this.slot(profile);
    const hydrated = slot.state === 'uninitialized';
    slot.active++;
    this.go(profile, slot, 'busy', hydrated ? 'task arrived; profile is built' : 'task arrived');
    return { ok: true, hydrated, archive: slot.archive };
  }

  /** A task ends. The profile is idle when it was the last one. */
  end(profile: string, outcome: 'completed' | 'failed'): void {
    const slot = this.slot(profile);
    slot.active = Math.max(0, slot.active - 1);
    slot.archive = {
      ...slot.archive,
      tasks_completed: slot.archive.tasks_completed + (outcome === 'completed' ? 1 : 0),
      tasks_failed: slot.archive.tasks_failed + (outcome === 'failed' ? 1 : 0),
      last_used_at: this.now(),
      last_outcome: outcome,
    };
    if (slot.active === 0 && slot.state === 'busy') this.go(profile, slot, 'idle', 'last task ended');
  }

  /** The operator holds the profile: running tasks finish, no new one is accepted. */
  suspend(profile: string, reason = 'suspended by the operator'): void {
    const slot = this.slot(profile);
    if (slot.state === 'suspended') return;
    this.go(profile, slot, 'suspended', reason);
  }

  resume(profile: string): void {
    const slot = this.slot(profile);
    if (slot.state !== 'suspended') throw new InvalidTransition(profile, slot.state, 'idle');
    this.go(profile, slot, slot.active > 0 ? 'busy' : 'idle', 'resumed by the operator');
  }

  terminate(profile: string, reason = 'retired by the operator'): void {
    const slot = this.slot(profile);
    if (slot.state === 'terminated') return;
    this.go(profile, slot, 'terminated', reason);
    this.options.release?.(profile);
  }

  reactivate(profile: string): void {
    const slot = this.slot(profile);
    if (slot.state !== 'terminated') throw new InvalidTransition(profile, slot.state, 'uninitialized');
    this.go(profile, slot, 'uninitialized', 'reactivated by the operator');
  }

  /** Releases every profile that has been idle long enough. Returns the ones released. Meant to run on a timer. */
  sweep(): string[] {
    const released: string[] = [];
    for (const [profile, slot] of this.slots) {
      if (slot.state !== 'idle' || slot.active > 0 || this.now() - slot.idleSince < this.idleAfterMs) continue;
      // Not released when the profile holds a run or a decision: the idle clock restarts and it is looked at again later
      if (this.options.release && !this.options.release(profile)) {
        slot.idleSince = this.now();
        continue;
      }
      this.options.archive?.archiveProfile(profile, slot.archive);
      this.go(profile, slot, 'uninitialized', 'idle too long; state archived and resources released');
      released.push(profile);
    }
    return released;
  }

  views(): ProfileLifecycleView[] {
    return [...this.slots].map(([profile, slot]) => ({
      profile,
      state: slot.state,
      active: slot.active,
      ...(slot.state === 'idle' && { idleForMs: this.now() - slot.idleSince }),
      archive: slot.archive,
    }));
  }
}
