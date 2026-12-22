import { AsyncLocalStorage } from "node:async_hooks";
import { type CallScope, withReadSignal } from "#/cli/platform/call-signal";

const calls = new AsyncLocalStorage<CallScope>();

/**
 * Run a deploy or a removal with the signal that stops its waits and its reads. Each call has its
 * own signal, so runs going on at once in one process do not stop each other.
 * @param signal - Signal of the call, or undefined when it cannot be stopped
 * @param run - The run
 * @returns What the run returns
 */
export async function withDeploySignal<T>(
  signal: AbortSignal | undefined,
  run: () => Promise<T>,
): Promise<T> {
  return await withReadSignal(signal, (call) => calls.run(call, run));
}

/**
 * The signal of the enclosing {@link withDeploySignal}.
 * @returns The signal, or undefined outside a run or when the run has none
 */
export function deploySignal(): AbortSignal | undefined {
  return calls.getStore()?.signal;
}

/**
 * The call of the enclosing {@link withDeploySignal}, which binds the run's Operator clients.
 * @returns The call, or undefined outside a run
 */
export function deployCall(): CallScope | undefined {
  return calls.getStore();
}

/**
 * Run a step of the enclosing {@link withDeploySignal}, as {@link CallScope.step} does.
 * @param run - The step
 * @returns What the step returns
 */
export async function deployStep<T>(run: () => Promise<T>): Promise<T> {
  const call = deployCall();
  return call ? await call.step(run) : await run();
}

/**
 * Whether an error is the reason the signal of the enclosing {@link withDeploySignal} aborted with.
 * @param error - Error to check
 * @returns True when the signal aborted with this error as its reason
 */
export function isDeployAbortReason(error: unknown): boolean {
  const signal = deploySignal();
  return signal?.aborted === true && error === signal.reason;
}
