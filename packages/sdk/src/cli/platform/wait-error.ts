import { Code, ConnectError } from "@connectrpc/connect";
import { isCLIError } from "#/cli/errors/errors";

/**
 * Format a caught error into a string for diagnostics.
 * @param error - Error to format
 * @returns Error message, followed by the details of a CLI error
 */
export function formatWaitError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return isCLIError(error) && error.details ? `${error.message} ${error.details}` : error.message;
}

/**
 * Check whether a polling error is retryable (transient platform errors).
 * @param error - Error to check
 * @returns True if the error should be retried
 */
export function isRetryableWaitError(error: unknown): boolean {
  if (!(error instanceof ConnectError)) {
    return false;
  }
  return (
    error.code === Code.Aborted ||
    error.code === Code.ResourceExhausted ||
    error.code === Code.Unavailable
  );
}

/**
 * Join the signals that stop a request, so that either one does.
 * @param first - Signal, or undefined
 * @param second - Signal, or undefined
 * @returns A signal that aborts with either, or undefined when there is none
 */
export function eitherSignal(
  first: AbortSignal | undefined,
  second: AbortSignal | undefined,
): AbortSignal | undefined {
  return first && second ? AbortSignal.any([first, second]) : (first ?? second);
}

/**
 * Send a request that the signal stops.
 * @param request - Sends the request
 * @param signal - Signal that stops the request
 * @returns The response; rejects with the signal's reason once it aborts, else with the request's failure
 */
export async function sendUntilAborted<Response>(
  request: () => Promise<Response>,
  signal: AbortSignal | undefined,
): Promise<Response> {
  try {
    return await request();
  } catch (error) {
    signal?.throwIfAborted();
    throw error;
  }
}

/**
 * Send one poll request, turning a failure the next poll may not meet into its message.
 * @param request - Sends the request
 * @param signal - Signal that stops the wait
 * @returns The response, or the message of a retryable failure; rejects with any other failure
 */
export async function pollOnce<Response>(
  request: () => Promise<Response>,
  signal: AbortSignal | undefined,
): Promise<{ response: Response } | { failure: string }> {
  try {
    return { response: await sendUntilAborted(request, signal) };
  } catch (error) {
    if (!isRetryableWaitError(error)) throw error;
    return { failure: formatWaitError(error) };
  }
}

/**
 * Wait for a promise, ending early when the signal aborts; the work behind the promise goes on.
 * @param promise - What to wait for
 * @param signal - Signal that stops the wait
 * @returns What the promise resolves to; rejects with the signal's reason once it aborts
 */
export async function untilAborted<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) return await promise;
  promise.catch(() => {});
  signal.throwIfAborted();
  let stop: () => void = () => {};
  const aborted = new Promise<undefined>((resolve) => {
    stop = () => resolve(undefined);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    const settled = await Promise.race([promise.then((value) => ({ value })), aborted]);
    signal.throwIfAborted();
    return (settled as { value: T }).value;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/**
 * Wait before the next poll, ending early when the signal aborts.
 * @param ms - Milliseconds to wait
 * @param signal - Signal that stops the wait
 * @returns Resolves after `ms`; rejects with the signal's reason once it aborts
 */
export async function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted();
  await new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener("abort", finish, { once: true });
  });
  signal?.throwIfAborted();
}
