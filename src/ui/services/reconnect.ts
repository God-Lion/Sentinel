/**
 * Getting a dropped connection back: tries `open` after each delay in turn until it works, and stops trying the moment the caller no
 * longer wants the connection. Returns whether it is open again. Pure of the browser, so the policy can be tested.
 */
export const VOICE_RECONNECT_DELAYS_MS: readonly number[] = [500, 1500, 3000, 6000, 10_000];

/** Applies symmetric jitter (±jitterRatio) to prevent synchronized reconnect storms across tabs. */
export function jitteredDelayMs(baseMs: number, jitterRatio = 0.25, rand: () => number = Math.random): number {
  if (jitterRatio <= 0 || baseMs <= 0) return Math.max(0, Math.round(baseMs));
  const spread = baseMs * jitterRatio;
  return Math.max(1, Math.round(baseMs - spread + rand() * spread * 2));
}

export async function reconnectWithBackoff(
  open: () => Promise<void>,
  options: {
    delays?: readonly number[];
    wanted: () => boolean;
    sleep?: (ms: number) => Promise<void>;
    /** Fractional jitter (±ratio). Defaults to 0.25 in live runtime, 0 when a custom test `sleep` is provided. */
    jitterRatio?: number;
    rand?: () => number;
  }
): Promise<boolean> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const jitter = options.jitterRatio ?? (options.sleep ? 0 : 0.25);
  for (const delay of options.delays ?? VOICE_RECONNECT_DELAYS_MS) {
    await sleep(jitter > 0 ? jitteredDelayMs(delay, jitter, options.rand) : delay);
    if (!options.wanted()) return false;
    try {
      await open();
      return options.wanted();
    } catch {
      // The server may still be starting: the next, longer wait
    }
  }
  return false;
}

/**
 * Single-flight wrapper around `reconnectWithBackoff` so concurrent close/error triggers
 * share one in-flight reconnect loop instead of launching parallel retry storms.
 */
export function createSingleFlightReconnect(
  open: () => Promise<void>,
  options: Parameters<typeof reconnectWithBackoff>[1]
): () => Promise<boolean> {
  let inFlight: Promise<boolean> | null = null;
  return () => {
    if (!inFlight) {
      inFlight = reconnectWithBackoff(open, options).finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  };
}
