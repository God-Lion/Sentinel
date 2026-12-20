/**
 * The presence bus: one place where what happens in the system is announced as it happens.
 *
 * Until now each store kept its own listeners (the board's `onSettled`, the alerts' `addListener`) and the assistant only learned
 * what had changed by reading every store again when someone asked. The bus carries those happenings as typed events, numbered in
 * the order they arrived, so the situation model can keep a running picture and the notifier can tell the owner without being asked.
 *
 * In-process only: one server, one bus. Publishing never throws; a listener that fails is logged and the others still hear.
 */

export type PresenceEvent =
  | {
      kind: 'task.settled';
      taskId: string;
      title: string;
      app: string;
      /** The board's label: completed, failed, rejected, cancelled, suspended (parked at the approval gate). */
      outcome: string;
      trigger: 'human' | 'autopilot';
      /** It failed because the model provider did, and may be retried by itself. */
      transient: boolean;
      note?: string;
    }
  | {
      kind: 'run.finished';
      initiativeId: string;
      profile: string;
      title?: string;
      workspace: string;
      /** The run's own status (EXECUTED_SUCCESSFULLY, FAILED_EXECUTION, CANCELLED, SUSPENDED_AWAITING_APPROVAL...). */
      status: string;
      filesChanged: number;
      gatePassed?: boolean;
      error?: string;
    }
  | { kind: 'alert.raised'; key: string; alertKind: string; severity: 'info' | 'warning' | 'critical'; title: string; detail: string }
  | { kind: 'graph.refreshed'; workspace: string; summary: string }
  | { kind: 'graph.refresh_failed'; workspace: string; error: string }
  | {
      /** A step of a run: an agent or node started, completed or failed, a tool failed, or something worth a warning was logged. */
      kind: 'run.event';
      initiativeId: string;
      /** The run's own event type: node, tool_result or log. */
      type: string;
      name: string;
      status: string;
      summary: string;
    }
  | {
      /** A task delegated to another profile (A2A) changed state. */
      kind: 'a2a.task';
      taskId: string;
      traceId: string;
      recipient: string;
      /** queued, running, waiting, succeeded, failed, interrupted or cancelled. */
      state: string;
      background: boolean;
    }
  | {
      /** A schedule fired, ended, was missed or skipped. */
      kind: 'schedule.event';
      scheduleId: string;
      name: string;
      state: 'fired' | 'completed' | 'failed' | 'cancelled' | 'missed' | 'skipped';
      initiativeId?: string;
      detail?: string;
      /** The schedule switched itself off because of this. */
      disabled?: boolean;
    }
  | {
      /** An autonomic routine of the entity (dream, patrol, reflect, ideate, orient) ended. */
      kind: 'routine.settled';
      name: string;
      ok: boolean;
      summary?: string;
      error?: string;
      /** Failures in a row, including this one. */
      failuresInRow: number;
    }
  | {
      /** The repository's HEAD moved (pull, commit, checkout, merge): one digest per burst, built from `git diff base..head`. */
      kind: 'codebase.updated';
      workspace: string;
      branch: string;
      baseSha: string;
      headSha: string;
      commits: number;
      files: number;
      sample: string[];
      subsystems: string[];
      riskTier?: 'low' | 'medium' | 'high' | 'critical';
      riskDomains?: string[];
      affectedNodes?: number;
      sensitiveProfiles?: string[];
    }
  | {
      /** Files in a watched workspace changed (debounced: one event per burst). */
      kind: 'workspace.changed';
      workspace: string;
      files: number;
      /** Up to a few of the paths, relative to the workspace. */
      sample: string[];
    }
  | {
      /** Something is held for the owner's decision that a word or a tap can settle: a budget that ran out, or a gate with nothing covering it. */
      kind: 'trust.ask';
      askId: string;
      ask: 'budget' | 'gate' | 'action';
      title: string;
      detail: string;
      /** For a budget: what extending it by the suggested amount would add, in dollars. */
      amountUsd?: number;
    }
  | {
      /** A gate was lifted by a standing permission the owner granted, not by a decision made at the time. */
      kind: 'trust.auto';
      taskId: string;
      title: string;
      app: string;
      grantId: string;
      risk: 'low' | 'medium';
    }
  | {
      /** Something in the house the owner would want to know: a door unlocked, an alarm triggered, a watched device changed. */
      kind: 'home.alert';
      entityId: string;
      name: string;
      from?: string;
      to: string;
      /** The class the policy gives the device. */
      class: 'read' | 'reversible' | 'guarded' | 'critical';
    }
  | {
      /** A watched device changed state (all of them, in bursts: kept apart like the other chatter). */
      kind: 'home.state';
      entityId: string;
      name: string;
      from?: string;
      to: string;
    }
  | {
      /**
       * Seraph lost sight of the house, or has it back. Told once per outage after a grace period, never for a blip: while it lasts nothing
       * in the house is watched, so a door can open unheard.
       */
      kind: 'home.link';
      up: boolean;
      /** When Home Assistant stopped answering. */
      since: number;
      /** When it is back: how long it was out, in milliseconds. */
      downMs?: number;
      /** Why, in a few words, when known (never a server's own text). */
      reason?: string;
    }
  | {
      /** How an action the owner approved ended. */
      kind: 'home.result';
      ok: boolean;
      summary: string;
    }
  | { kind: 'job.queued'; jobId: string; conversationId: string; title: string; runEpoch: number; message?: string }
  | { kind: 'job.needs_input'; jobId: string; conversationId: string; title: string; runEpoch: number; message?: string }
  | { kind: 'job.completed'; jobId: string; conversationId: string; title: string; runEpoch: number; message?: string }
  | { kind: 'job.failed'; jobId: string; conversationId: string; title: string; runEpoch: number; message?: string }
  | {
      /** Seraph noticed a track record that could earn a standing permission. A suggestion: only the owner can grant it. */
      kind: 'trust.proposal';
      profile: string;
      runs: number;
      line: string;
    }
  | {
      /** Real-time state change for a local SLM model (primary or secondary). */
      kind: 'slm.model_state';
      modelId: 'primary' | 'secondary';
      model: string;
      state: 'stopped' | 'idle' | 'running' | 'degraded';
      inflight: number;
      queueDepth: number;
      activeLanes: Array<'decision' | 'agent' | 'background'>;
      latencyMs?: number;
      errorCode?: string;
      updatedAt: number;
    }
  | {
      /** Throttled dispatcher routing event (lane -> primary/secondary, with optional fallback origin). */
      kind: 'slm.dispatch';
      id: string;
      lane: 'decision' | 'agent' | 'background';
      target: 'primary' | 'secondary';
      fallbackFrom?: 'primary' | 'secondary';
      ts: number;
    };

export type PresenceKind = PresenceEvent['kind'];

/** Kinds that arrive in bursts and say little each. They are kept apart, so a busy run cannot push out the events that matter. */
export const CHATTER_KINDS: ReadonlySet<PresenceKind> = new Set<PresenceKind>([
  'run.event',
  'workspace.changed',
  'a2a.task',
  'home.state',
  'slm.model_state',
  'slm.dispatch',
]);

/** An event as the bus hands it on: numbered and timed. */
export type Happening = PresenceEvent & { seq: number; at: number };

export type PresenceListener = (event: Happening) => void;

export interface PresenceBusOptions {
  now?: () => number;
  /** How many of the newest events are kept for late readers. Default 500. */
  keep?: number;
  /** How many of the newest chatter events (`CHATTER_KINDS`) are kept. Default 300. */
  keepChatter?: number;
  log?: (message: string) => void;
}

export class PresenceBus {
  private readonly listeners = new Set<PresenceListener>();
  private readonly clock: () => number;
  private readonly keep: number;
  private readonly log: (message: string) => void;
  private readonly keepChatter: number;
  private readonly kept: Happening[] = [];
  private readonly chatter: Happening[] = [];
  private nextSeq = 1;

  constructor(options: PresenceBusOptions = {}) {
    this.clock = options.now ?? Date.now;
    this.keep = Math.max(1, options.keep ?? 500);
    this.keepChatter = Math.max(1, options.keepChatter ?? 300);
    this.log = options.log ?? ((message) => console.warn(`[Presence] ${message}`));
  }

  /** Announces an event to every listener, synchronously. Returns it as it was numbered. */
  publish(event: PresenceEvent): Happening {
    const happening = { ...event, seq: this.nextSeq++, at: this.clock() } as Happening;
    const [ring, size] = CHATTER_KINDS.has(event.kind) ? [this.chatter, this.keepChatter] : [this.kept, this.keep];
    ring.push(happening);
    if (ring.length > size) ring.splice(0, ring.length - size);
    for (const listener of [...this.listeners]) {
      try {
        listener(happening);
      } catch (err) {
        this.log(`a listener failed on ${event.kind}: ${(err as Error)?.message ?? err}`);
      }
    }
    return happening;
  }

  /** Hears every event from now on. Returns the function that stops listening. */
  subscribe(listener: PresenceListener): () => void {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  /** The kept events after `seq` (all of them by default), oldest first. `kinds` limits which. */
  since(seq = 0, kinds?: ReadonlySet<string>): Happening[] {
    return [...this.kept, ...this.chatter].filter((e) => e.seq > seq && (!kinds || kinds.has(e.kind))).sort((a, b) => a.seq - b.seq);
  }

  /** The number of the newest event, 0 before the first. */
  get lastSeq(): number {
    return this.nextSeq - 1;
  }
}

let shared: PresenceBus | undefined;

/** The bus of this process. Code that announces something publishes here; it costs nothing when nobody listens. */
export function getPresenceBus(): PresenceBus {
  shared ??= new PresenceBus();
  return shared;
}

/** Forgets the shared bus (tests). */
export function resetPresenceBus(bus?: PresenceBus): void {
  shared = bus;
}
