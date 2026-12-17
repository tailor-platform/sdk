import { ConnectError } from "@connectrpc/connect";
import { onTestFinished, vi } from "vitest";
import { internalError } from "#/cli/errors/errors";

/**
 * A request that never answers: it fails as the transport does once its signal aborts.
 * @param signal - Signal the request was sent with
 * @returns A promise rejected when the signal aborts, or at once when it already aborted or the request carries no signal
 */
export function neverAnswers(signal: AbortSignal | undefined): Promise<never> {
  if (!signal) return Promise.reject(internalError("request sent without a signal"));
  if (signal.aborted) return Promise.reject(ConnectError.from(signal.reason));
  return new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(ConnectError.from(signal.reason)));
  });
}

/** Freeze the clock until the current test ends, so only a signal can end a wait. */
export function freezeDate(): void {
  vi.useFakeTimers({ toFake: ["Date"] });
  onTestFinished(() => {
    vi.useRealTimers();
  });
}
