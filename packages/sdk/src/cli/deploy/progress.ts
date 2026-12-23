import { AsyncLocalStorage } from "node:async_hooks";
import type { DeployProgressEvent } from "./progress-events";

const listeners = new AsyncLocalStorage<(event: DeployProgressEvent) => void>();

function ignore(): void {}

/**
 * Run a deploy step with a listener for the progress the code under it reports through
 * {@link reportDeployProgress}. Each call has its own listener, so deploys running at once in one
 * process do not see each other's events.
 * @param onProgress - Listener for the events, or undefined to drop them
 * @param run - Step to run
 * @returns What the step returns
 */
export function withDeployProgress<T>(
  onProgress: ((event: DeployProgressEvent) => void) | undefined,
  run: () => T,
): T {
  return listeners.run(onProgress ?? ignore, run);
}

/**
 * Report a deploy's progress to the listener of the enclosing {@link withDeployProgress}; outside
 * one, the event is dropped.
 * @param event - What happened
 */
export function reportDeployProgress(event: DeployProgressEvent): void {
  listeners.getStore()?.(event);
}
