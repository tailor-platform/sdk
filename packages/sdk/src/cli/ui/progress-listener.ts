import { errorSummary } from "#/cli/errors/errors";
import { logger } from "./logger";

function ignore(): void {}

/**
 * Wrap an `onProgress` listener so that it receives a copy of each event, and an error it throws, or
 * a rejection of a promise it returns, is logged as a warning, once per wrapped listener: neither an
 * edit to the event nor a failure changes what the caller does or returns.
 * @param listener - The listener the caller passed, or undefined
 * @returns A listener that never throws
 */
export function guardProgressListener<E>(
  listener: ((event: E) => void) | undefined,
): (event: E) => void {
  if (!listener) return ignore;
  let warned = false;
  const warn = (error: unknown) => {
    if (warned) return;
    warned = true;
    logger.warn(`A progress listener failed: ${errorSummary(error)}`);
  };
  return (event) => {
    try {
      const returned: unknown = listener(structuredClone(event));
      if (returned instanceof Promise) returned.catch(warn);
    } catch (error) {
      warn(error);
    }
  };
}
