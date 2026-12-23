import { pollOnce, sleep } from "#/cli/platform/wait-error";

export interface PollWithTimeoutParams<Response, T> {
  /** Wait between polls in milliseconds */
  interval: number;
  /** Milliseconds left to wait; undefined when the wait is unlimited */
  remainingMs: () => number | undefined;
  /** Stops the wait, which then rejects with its reason */
  signal: AbortSignal | undefined;
  /**
   * Sends one poll. The wait does not cut it off when the time runs out: a `send` that must end by
   * then bounds itself.
   */
  send: () => Promise<Response>;
  /** Called with the message of each transient failure */
  onPollFailed: (message: string) => void;
  /**
   * Returns the result that ends the wait, or undefined to poll again. Neither the signal nor the
   * time left cuts off a promise it returns. The signal is not checked after a result: a caller
   * that must not return one once it aborted checks it here.
   */
  onResponse: (response: Response) => T | undefined | Promise<T | undefined>;
  /** Returns the result when no time is left, or throws to reject the wait */
  onTimeout: () => T;
}

/**
 * Poll until a response settles the wait, the time runs out, or a poll fails for good.
 * @param params - What to poll and how long to keep polling
 * @returns The result of `onResponse` or `onTimeout`; rejects with the error a callback throws,
 * with the signal's reason once it aborts, or with the failure that is not transient
 */
export async function pollWithTimeout<Response, T>(
  params: PollWithTimeoutParams<Response, T>,
): Promise<T> {
  const { interval, signal } = params;
  while (true) {
    signal?.throwIfAborted();
    const remainingMs = params.remainingMs();
    if (remainingMs !== undefined && remainingMs <= 0) return params.onTimeout();

    const polled = await pollOnce(params.send, signal);
    if ("failure" in polled) {
      params.onPollFailed(polled.failure);
    } else {
      const settled = await params.onResponse(polled.response);
      if (settled !== undefined) return settled;
    }

    const pauseLimitMs = params.remainingMs() ?? Number.POSITIVE_INFINITY;
    if (pauseLimitMs > 0) await sleep(Math.min(interval, pauseLimitMs), signal);
  }
}
