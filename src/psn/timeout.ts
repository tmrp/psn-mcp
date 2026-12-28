/** How long one request to Sony may take, its whole answer included. */
export const REQUEST_TIMEOUT_MS = 30_000;

/**
 * Runs one request under a time limit. `run` must pass the signal to `fetch`
 * and read the body itself: an answer can also stop halfway. `failure` is the
 * start of the error for a request that runs out of time.
 */
export async function withTimeout<T>(
  failure: string,
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  try {
    return await run(AbortSignal.timeout(timeoutMs));
  } catch (error) {
    if (!(error instanceof DOMException && error.name === "TimeoutError")) {
      throw error;
    }
    throw new Error(`${failure} within ${timeoutMs / 1000} seconds.`, {
      cause: error,
    });
  }
}
