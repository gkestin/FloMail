/**
 * Runs `run` with an AbortSignal that fires after `ms`. A request that hangs
 * (captive portal, dead proxy) fails with `message` instead of leaving the
 * session waiting forever. Pure: only timers.
 */
export async function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>, ms: number, message: string): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(message));
    }, ms);
  });
  try {
    // The race also covers a `run` that ignores the signal.
    return await Promise.race([run(controller.signal), expired]);
  } catch (e) {
    throw controller.signal.aborted ? new Error(message) : e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}
