/** Longest delay a timer can count: a longer one fires at once or is rejected. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/** What a read bounded by a deadline ended with. */
export type DeadlineRead<T> = { timedOut: false; value: T } | { timedOut: true };

/**
 * Run one read whose signal aborts at the deadline, or after the longest timer delay when the
 * deadline is further away. A deadline that has already passed times out without running the
 * read. A failure after the abort is the timeout, decided by the signal rather than the clock,
 * because the signal's timer can fire a few milliseconds before the clock reaches the deadline.
 * Any other failure is rethrown.
 * @param deadline - Epoch milliseconds by which the read must finish; none when it is unlimited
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
  const signal = AbortSignal.timeout(Math.min(budget, MAX_TIMER_DELAY_MS));
  try {
    return { timedOut: false, value: await read(signal) };
  } catch (error) {
    if (signal.aborted) return { timedOut: true };
    throw error;
  }
}
