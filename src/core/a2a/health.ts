/**
 * How a profile is performing, judged from the runs the assistant has seen it do, against what its registry entry says to expect
 * (`sla.typical_seconds`). A profile whose recent runs take several times longer than that, or keep failing "not now", is degraded:
 * its model or provider is slow or struggling. Then, if the operator has named a smaller, faster provider
 * (`PIPELINE_A2A_DEGRADED_PROVIDER`), non-sensitive work goes to that one so the owner still gets an answer, and the answer says so.
 *
 * Sensitive profiles (money, access, code) are never downgraded: a faster answer is not worth a worse decision there, and they wait
 * (or fail clearly) instead.
 */
import type { RegistryEntry } from './registry.js';

export interface HealthSample {
  /** Run time in ms (of a run that ended in a verdict, or timed out). */
  ms: number;
  /** False for a "not now" failure: a provider limit, a refused connection, a timeout. */
  ok: boolean;
}

export interface HealthView {
  samples: number;
  medianMs: number | undefined;
  failureRate: number;
}

export interface Degradation {
  degraded: boolean;
  reason?: string;
}

export interface HealthOptions {
  /** How many recent runs count. Default 8. */
  window?: number;
  /** Fewest runs before a judgement is made. Default 3. */
  minSamples?: number;
  /** Failure share of the window at which the profile counts as degraded. Default 0.5. */
  failureRate?: number;
}

const median = (values: readonly number[]): number | undefined => {
  if (values.length === 0) return undefined;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

export class HealthTracker {
  private readonly samples = new Map<string, HealthSample[]>();
  private readonly window: number;
  private readonly minSamples: number;
  private readonly failureRate: number;

  constructor(options: HealthOptions = {}) {
    this.window = options.window ?? 8;
    this.minSamples = options.minSamples ?? 3;
    this.failureRate = options.failureRate ?? 0.5;
  }

  record(profile: string, sample: HealthSample): void {
    const list = this.samples.get(profile) ?? [];
    list.push(sample);
    if (list.length > this.window) list.shift();
    this.samples.set(profile, list);
  }

  view(profile: string): HealthView {
    const list = this.samples.get(profile) ?? [];
    return {
      samples: list.length,
      medianMs: median(list.filter((s) => s.ok).map((s) => s.ms)),
      failureRate: list.length === 0 ? 0 : list.filter((s) => !s.ok).length / list.length,
    };
  }

  /** Forgets what was seen: the profile was repaired, or its model was changed. */
  reset(profile: string): void {
    this.samples.delete(profile);
  }

  assess(entry: RegistryEntry): Degradation {
    const view = this.view(entry.id);
    if (view.samples < this.minSamples) return { degraded: false };
    const limitMs = entry.sla.typical_seconds * entry.sla.degrade_factor * 1000;
    if (view.medianMs !== undefined && view.medianMs > limitMs) {
      return { degraded: true, reason: `its recent runs take ${Math.round(view.medianMs / 1000)}s, more than ${entry.sla.degrade_factor} times the ${entry.sla.typical_seconds}s it usually takes` };
    }
    if (view.failureRate >= this.failureRate) {
      return { degraded: true, reason: `${Math.round(view.failureRate * 100)}% of its recent runs failed because it was not available` };
    }
    return { degraded: false };
  }
}

/** The provider named for degraded service by `PIPELINE_A2A_DEGRADED_PROVIDER` (`gemini`, `deepseek`, `anthropic` or `local`), if any. */
export function degradedProviderFromEnv(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const value = env.PIPELINE_A2A_DEGRADED_PROVIDER?.trim().toLowerCase();
  return value && ['gemini', 'deepseek', 'anthropic', 'local'].includes(value) ? value : undefined;
}
