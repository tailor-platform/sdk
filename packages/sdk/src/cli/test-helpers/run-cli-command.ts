import { runCommand, type AnyCommand, type DepsOf } from "@politty/zod";
import { z } from "zod";
import { commonArgs, loadEnvFilesFromArgv } from "#/cli/args/args";
import { tailorArgv } from "./process-argv";

/** Options for {@link runCliCommand}. */
export type RunCliCommandOptions<C> = {
  /** The deps the command receives as `args.$deps`, such as a `fakeCliDeps()` result */
  deps?: DepsOf<C> | undefined;
};

/**
 * Run a command with the global arguments, env-file loading, and `process.argv` of the CLI entry point.
 * @param command - Command to run
 * @param argv - Arguments after the command path
 * @param options - Deps to pass to the command
 * @returns Result of the run
 */
export async function runCliCommand<C extends AnyCommand>(
  command: C,
  argv: string[],
  options: RunCliCommandOptions<C> = {},
) {
  using _argv = tailorArgv(argv);
  return await runCommand(command, argv, {
    // strip unknown keys
    globalArgs: z.object(commonArgs),
    setup: () => loadEnvFilesFromArgv(argv),
    deps: options.deps,
  });
}
