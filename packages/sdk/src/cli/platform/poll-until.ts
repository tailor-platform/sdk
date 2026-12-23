import { readWithinDeadline } from "#/cli/platform/read-within-deadline";
import { isRetryableWaitError } from "#/cli/platform/wait-error";

export interface PollUntilParams<T> {
  /** Wait between reads in milliseconds */
  pollInterval: number;
  /** Epoch milliseconds after which polling stops; none when it is unlimited */
  deadline: number | undefined;
  /** One read. Resolves to the result that ends polling, or to undefined to read again. */
  read: (signal: AbortSignal | undefined) => Promise<T | undefined>;
  /** Result when the deadline passed before a read (`deadline`) or while one was running (`read`) */
  onTimeout: (stage: "deadline" | "read") => T;
  /**
   * Result for a failure that is not retryable, including one `onTimeout` throws. An error from the
   * `deadline` call made right after a read, in place of the next pause, rejects `pollUntil` instead.
   */
  onError: (error: unknown) => T;
  /** Called with each retryable failure */
  onRetry?: ((error: unknown) => void) | undefined;
}

/**
 * Read repeatedly until a read settles, the deadline passes, or a read fails for good.
 * @param params - What to read and how long to keep reading
 * @returns What ended polling
 */
export async function pollUntil<T>(params: PollUntilParams<T>): Promise<T> {
  const { pollInterval, deadline } = params;
  while (true) {
    try {
      if (deadline !== undefined && Date.now() >= deadline) return params.onTimeout("deadline");
      const outcome = await readWithinDeadline(deadline, params.read);
      if (outcome.timedOut) return params.onTimeout("read");
      if (outcome.value !== undefined) return outcome.value;
    } catch (error) {
      if (!isRetryableWaitError(error)) return params.onError(error);
      params.onRetry?.(error);
    }
    const remaining = deadline === undefined ? pollInterval : deadline - Date.now();
    if (remaining <= 0) return params.onTimeout("deadline");
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollInterval, remaining)));
  }
}
