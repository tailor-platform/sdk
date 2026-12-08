import { internalError } from "#/cli/errors/errors";
import { initOperatorClient } from "./client";
import { loadAccessToken, loadWorkspaceId } from "./context";

/**
 * The Platform access commands receive as politty's `args.$deps`: `main.ts` passes
 * {@link defaultCliDeps}, and tests pass fakes to `runCommand`.
 */
export interface CliDeps {
  loadAccessToken: typeof loadAccessToken;
  initOperatorClient: typeof initOperatorClient;
  loadWorkspaceId: typeof loadWorkspaceId;
}

/** The deps that load the real credentials and create real clients. */
// Wrapped so a test's partial vi.mock of a loader's module still loads this module.
export const defaultCliDeps: CliDeps = {
  loadAccessToken: (options) => loadAccessToken(options),
  initOperatorClient: (accessToken, config, options) =>
    initOperatorClient(accessToken, config, options),
  loadWorkspaceId: (options) => loadWorkspaceId(options),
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
