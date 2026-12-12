import { recordEnvFileArgs } from "#/cli/args/args";

/**
 * Sets `process.argv` to a `tailor` command line, and records its env files
 * as the CLI entry point loading them does, for the lifetime of the returned
 * disposable. Use with `using` so both are restored when the enclosing block
 * exits.
 * @param args - Arguments after the `tailor` executable
 * @returns A `Disposable` that restores `process.argv` and the recorded env files
 */
export function tailorArgv(args: readonly string[]): Disposable {
  const originalArgv = process.argv;
  process.argv = ["node", "tailor", ...args];
  const restoreEnvFiles = recordEnvFileArgs(args);
  return {
    [Symbol.dispose]() {
      restoreEnvFiles();
      process.argv = originalArgv;
    },
  };
}
