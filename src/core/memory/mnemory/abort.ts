/**
 * Shared AbortSignal helpers for Mnemory and Hippocampus operations.
 */

export interface AbortOptions {
  signal?: AbortSignal;
}

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (!(err instanceof Error)) return false;
  return err.name === 'AbortError' || err.name === 'TimeoutError';
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal) return;
  if (typeof signal.throwIfAborted === 'function') {
    signal.throwIfAborted();
    return;
  }
  if (signal.aborted) {
    throw signal.reason ?? Object.assign(new Error('Operation aborted'), { name: 'AbortError' });
  }
}

/**
 * Combines a caller signal with an optional internal timeout without leaking listeners.
 */
export function linkAbortSignal(
  callerSignal: AbortSignal | undefined,
  timeoutMs?: number
): { signal: AbortSignal | undefined; cleanup: () => void } {
  if (!callerSignal && !timeoutMs) {
    return { signal: undefined, cleanup: () => {} };
  }
  if (callerSignal && !timeoutMs) {
    return { signal: callerSignal, cleanup: () => {} };
  }

  const controller = new AbortController();
  const onCallerAbort = () => controller.abort(callerSignal?.reason);

  if (callerSignal) {
    if (callerSignal.aborted) {
      controller.abort(callerSignal.reason);
      return { signal: controller.signal, cleanup: () => {} };
    }
    callerSignal.addEventListener('abort', onCallerAbort, { once: true });
  }

  const timer = timeoutMs
    ? setTimeout(() => {
        controller.abort(Object.assign(new Error(`Timed out after ${timeoutMs}ms`), { name: 'TimeoutError' }));
      }, timeoutMs)
    : undefined;

  return {
    signal: controller.signal,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onCallerAbort);
    },
  };
}
