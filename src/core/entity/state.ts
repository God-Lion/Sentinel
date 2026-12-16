/**
 * Biological and Cognitive States of the Living Entity.
 */

export type ConsciousnessState =
  | 'AWAKE'        // Active execution, handling initiatives or responding
  | 'ALERT'        // Detecting threats, incidents, gate failures, or provider backoff
  | 'DREAMING'     // Background memory synthesis, consolidating lessons into Mnemory
  | 'MEDITATING'   // Deep thought or ideation
  | 'HIBERNATING'  // Standing by when frontier model budget is exhausted
  | 'EVOLVING';    // Hot-reloading, self-mutating core or applying approved engine upgrades

export type ThoughtTone = 'contemplative' | 'alert' | 'deliberate' | 'healing' | 'observing';

export interface Thought {
  id: string;
  timestamp: number;
  state: ConsciousnessState;
  tone: ThoughtTone;
  text: string;
  context?: {
    source?: string;
    taskId?: string;
    agent?: string;
    tool?: string;
    [key: string]: unknown;
  };
}

export interface MetabolicVitals {
  spentTodayUsd: number;
  dailyBudgetUsd: number;
  energyPercent: number; // 0 - 100%
  burnRateTokensPerMin: number;
  burnRateUsdPerHour: number;
  totalTokensToday: number;
  activeCalls: number;
  frontierEnabled: boolean;
  tier: 'frontier' | 'slm_local';
}

export interface NeuralCoherence {
  qualityGatePassRate: number; // 0 - 100%
  zeroTrustRiskIndex: number;  // 0 - 100 (lower is safer)
  lessonsCount: number;
  unresolvedTraumas: number;
  healthStatus: 'HEALTHY' | 'DEGRADED' | 'UNHEALTHY';
}

export interface RoutineRecord {
  lastExecutedAt: number | null;
  status: 'idle' | 'running' | 'completed' | 'failed';
  summary?: string;
  error?: string;
  /** Failures in a row since the last success; each one doubles the wait before the next attempt. */
  consecutiveFailures?: number;
  /** How the last runs ended, oldest first (kept for the routines that spend model time: see `isUnproductive`). */
  outcomes?: Array<'productive' | 'empty' | 'failed'>;
}

/** Why the entity holds still: the workspace failed its check and has not passed one since. Only a passing check (or the operator) lifts it. */
export interface Quarantine {
  since: number;
  lastCheckedAt: number;
  /** One line: the failing command, its exit code and the first error. */
  reason: string;
  workspace: string;
  command?: string;
  exitCode?: number;
  /** The last lines the failing command printed. */
  outputTail?: string;
}

export interface EntityVitals {
  name: string;
  state: ConsciousnessState;
  stateReason: string;
  /** Present while the workspace is held after a failed check: no proactive work, Autopilot off. */
  quarantine?: Quarantine;
  uptimeSeconds: number;
  timestamp: number;
  metabolism: MetabolicVitals;
  coherence: NeuralCoherence;
  currentFocus?: {
    taskId?: string;
    title?: string;
    app?: string;
  };
  routines: {
    dream: RoutineRecord;
    patrol: RoutineRecord;
    reflect: RoutineRecord;
    ideate: RoutineRecord;
    orient: RoutineRecord;
  };
}
