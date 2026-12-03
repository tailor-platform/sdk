/**
 * Turn what a repeating background job throws into one warning per distinct problem.
 * @param warn - Receives the warning text
 * @returns The reporter taking what failed and the thrown value
 */
export function createProblemReporter(warn: (message: string) => void) {
  let last: string | undefined;
  return (what: string, error: unknown): void => {
    const message = `${what}: ${error instanceof Error ? error.message : String(error)}`;
    if (message === last) return;
    last = message;
    warn(message);
  };
}
