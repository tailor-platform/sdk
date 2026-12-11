import { internalError } from "#/cli/errors/errors";

/** Longest time a deadline may lie ahead: a timer cannot count further. */
export const MAX_DEADLINE_DELAY_MS = 2_147_483_647;

/** What a read bounded by a deadline ended with. */
export type DeadlineRead<T> = { timedOut: false; value: T } | { timedOut: true };

/**
 * Run one read whose signal aborts at the deadline. A deadline that has already passed times out
 * without running the read. A failure after the abort is the timeout, decided by the signal rather
 * than the clock, because the signal's timer can fire a few milliseconds before the clock reaches
 * the deadline. Any other failure is rethrown.
 * @param deadline - Epoch milliseconds by which the read must finish, at most
 * {@link MAX_DEADLINE_DELAY_MS} ahead (a further one throws); none when it is unlimited
 * @param read - The read, given the signal to pass to its request
 * @returns The read's value, or that the deadline cut it off
 */
export async function readWithinDeadline<T>(
  deadline: number | undefined,
  read: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<DeadlineRead<T>> {
  if (deadline === undefined) return { timedOut: false, value: await read(undefined) };
  const budget = deadline - Date.now();
  if (budget <= 0) return { timedOut: true };
  if (budget > MAX_DEADLINE_DELAY_MS) {
    throw internalError(`A deadline more than ${MAX_DEADLINE_DELAY_MS} ms away cannot be timed.`);
  }
  const signal = AbortSignal.timeout(budget);
  try {
    return { timedOut: false, value: await read(signal) };
  } catch (error) {
    if (signal.aborted) return { timedOut: true };
    throw error;
  }
}
