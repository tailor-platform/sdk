import { AsyncLocalStorage } from "node:async_hooks";

const signals = new AsyncLocalStorage<AbortSignal | undefined>();

/**
 * Run a deploy or a removal with the signal that stops its waits. Each call has its own signal,
 * so runs going on at once in one process do not stop each other.
 * @param signal - Signal of the call, or undefined when it cannot be stopped
 * @param run - The run
 * @returns What the run returns
 */
export function withDeploySignal<T>(signal: AbortSignal | undefined, run: () => T): T {
  return signals.run(signal, run);
}

/**
 * The signal of the enclosing {@link withDeploySignal}.
 * @returns The signal, or undefined outside a run or when the run has none
 */
export function deploySignal(): AbortSignal | undefined {
  return signals.getStore();
}
