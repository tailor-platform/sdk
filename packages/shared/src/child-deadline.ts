import type { ChildProcess } from "node:child_process";

const KILL_GRACE_MS = 2000;
const OUTPUT_GRACE_MS = 2000;
const runningChildren = new Set<ChildProcess>();

function killRunningChildren(): void {
  for (const child of runningChildren) child.kill("SIGKILL");
}

export interface ChildDeadlineOptions {
  /** Stops the child when it aborts. */
  signal?: AbortSignal | undefined;
  /** Stops the child once it has run this long. */
  timeoutMs: number;
}

/**
 * Start a child process that stops when the caller's signal aborts or the deadline passes.
 * `start` hands the combined signal to `spawn`, which sends SIGTERM; a child still running
 * 2 seconds later, such as one whose synchronous loop keeps its SIGTERM listener from running,
 * gets SIGKILL, and so does every child still running when this process exits. `close` fires
 * even when a process the child left holds its output open: the output is closed as the child
 * exits once the signal has aborted, and 2 seconds after it exits otherwise.
 * @param start - Spawns the child with the given signal
 * @param options - The caller's signal and the deadline
 * @returns The child, and whether the deadline has passed
 */
export function startWithDeadline<Child extends ChildProcess>(
  start: (signal: AbortSignal) => Child,
  options: ChildDeadlineOptions,
): { child: Child; timedOut: () => boolean } {
  const deadline = AbortSignal.timeout(options.timeoutMs);
  const signal = AbortSignal.any(options.signal ? [options.signal, deadline] : [deadline]);
  const child = start(signal);
  if (runningChildren.size === 0) process.on("exit", killRunningChildren);
  runningChildren.add(child);
  child.once("exit", () => {
    runningChildren.delete(child);
    if (runningChildren.size === 0) process.off("exit", killRunningChildren);
    const closeTimer = setTimeout(
      () => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      },
      signal.aborted ? 0 : OUTPUT_GRACE_MS,
    );
    child.once("close", () => clearTimeout(closeTimer));
  });
  const killAfterGrace = () => {
    const killTimer = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    child.once("exit", () => clearTimeout(killTimer));
  };
  signal.addEventListener("abort", killAfterGrace, { once: true });
  child.once("exit", () => signal.removeEventListener("abort", killAfterGrace));
  return { child, timedOut: () => deadline.aborted };
}
