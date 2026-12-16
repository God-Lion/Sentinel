/**
 * Getting a dropped connection back: tries `open` after each delay in turn until it works, and stops trying the moment the caller no
 * longer wants the connection. Returns whether it is open again. Pure of the browser, so the policy can be tested.
 */
export const VOICE_RECONNECT_DELAYS_MS: readonly number[] = [500, 1500, 3000, 6000, 10_000];

export async function reconnectWithBackoff(
  open: () => Promise<void>,
  options: { delays?: readonly number[]; wanted: () => boolean; sleep?: (ms: number) => Promise<void> }
): Promise<boolean> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  for (const delay of options.delays ?? VOICE_RECONNECT_DELAYS_MS) {
    await sleep(delay);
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
