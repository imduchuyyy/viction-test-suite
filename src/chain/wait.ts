export interface WaitOptions {
  /** Give up after this many milliseconds. */
  timeoutMs: number;
  /** Poll interval in milliseconds. */
  intervalMs?: number;
  /** What is being waited for, used in the timeout error. */
  what: string;
}

/** Thrown from a wait check to stop waiting immediately (e.g. the process being waited on died). */
export class WaitAbort extends Error {}

/**
 * Poll `check` until it returns a value other than undefined, and return that value.
 * Errors thrown by `check` are retried until the timeout and reported if it expires,
 * except WaitAbort, which is rethrown at once.
 */
export async function waitFor<T>(check: () => Promise<T | undefined>, opts: WaitOptions): Promise<T> {
  const deadline = Date.now() + opts.timeoutMs;
  let lastError: unknown;
  for (;;) {
    try {
      const value = await check();
      if (value !== undefined) return value;
      lastError = undefined;
    } catch (err) {
      if (err instanceof WaitAbort) throw err;
      lastError = err;
    }
    if (Date.now() >= deadline) {
      const detail = lastError instanceof Error ? `: ${lastError.message}` : "";
      throw new Error(`timed out after ${opts.timeoutMs}ms waiting for ${opts.what}${detail}`);
    }
    await Bun.sleep(opts.intervalMs ?? 500);
  }
}
