import { internalError } from "#/cli/errors/errors";
import { initOperatorClient } from "./client";

/**
 * The Platform connection commands receive as politty's `args.$deps`: `main.ts` passes
 * {@link defaultCliDeps}, and tests pass fakes to `runCommand`.
 */
export interface CliDeps {
  initOperatorClient: typeof initOperatorClient;
}

/** The deps that create real clients. */
// Wrapped so a test's partial vi.mock of `./client` still loads this module.
export const defaultCliDeps: CliDeps = {
  initOperatorClient: (accessToken, config, options) =>
    initOperatorClient(accessToken, config, options),
};

/** The part of a command's args that carries its deps. */
export type CommandDepsArgs = {
  readonly $deps?: CliDeps | undefined;
};

/**
 * Take the deps a command was run with.
 * @param args - The command's args
 * @returns The deps from `runMain` or `runCommand`
 */
export function cliDeps(args: CommandDepsArgs): CliDeps {
  if (!args.$deps) {
    throw internalError(
      "The command was run without CLI deps; pass `deps` to runMain or runCommand.",
    );
  }
  return args.$deps;
}
