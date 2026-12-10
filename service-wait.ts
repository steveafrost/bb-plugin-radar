// Waits for background services. bb gives a service a few seconds to return from start() after
// it aborts the signal; a service that is still waiting then leaves the plugin "degraded" until
// bb restarts. Every wait in start() goes through these, so start() returns at once on abort.

/**
 * Sleeps `ms`, or until `signal` aborts, or until the function handed to `onWake` is called.
 * Returns at once when the signal is already aborted: an "abort" listener added after the
 * abort never fires, so the sleep would otherwise run its full time.
 */
export function abortableSleep(signal: AbortSignal, ms: number, onWake?: (wake: (() => void) | undefined) => void): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || !(ms > 0)) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      onWake?.(undefined);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    onWake?.(finish);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/**
 * Resolves when `work` settles or `signal` aborts, whichever is first. A rejection of `work`
 * is passed on while the signal is live; after an abort the work is left to end by itself
 * (its own abort handling stops it) and its late rejection is swallowed.
 */
export function settledOrAborted(signal: AbortSignal, work: Promise<unknown>): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      work.catch(() => undefined);
      return resolve();
    }
    const onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      () => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        if (signal.aborted) resolve();
        else reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
