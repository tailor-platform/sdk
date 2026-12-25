import { createDefineCommand, extractFields } from "@politty/zod";
import { tryLoadWorkspaceId } from "#/cli/platform/context";
import { withTargetWorkspaceEnv } from "./env-vars";
import type { CliDeps } from "#/cli/platform/deps";
import type { CommonArgsType } from "./args";

interface WorkspaceSelection {
  "workspace-id"?: string | undefined;
  profile?: string | undefined;
}

interface RunnableCommandConfig {
  args?: Parameters<typeof extractFields>[0] | undefined;
  run?: ((args: WorkspaceSelection) => unknown) | undefined;
}

/**
 * Make commands that take `--workspace-id` run with `TAILOR_PLATFORM_WORKSPACE_ID` set to the
 * workspace that the option, the variable, or the profile names, so that the config they load can
 * read it. A selection that names no usable workspace is left to the command to report.
 * @param define - Function that defines a command
 * @returns The function that defines the command to run this way
 */
function withNamedWorkspaceEnv<Define extends (config: never) => unknown>(define: Define): Define {
  const defineWithEnv = (config: RunnableCommandConfig) => {
    const { args: schema, run } = config;
    const takesWorkspaceId =
      schema && extractFields(schema).fields.some(({ name }) => name === "workspace-id");
    if (!run || !takesWorkspaceId) return define(config as never);
    const runWithEnv = (args: WorkspaceSelection) =>
      withTargetWorkspaceEnv(async (setTarget) => {
        const workspaceId = await tryLoadWorkspaceId({
          workspaceId: args["workspace-id"],
          profile: args.profile,
        }).catch(() => undefined);
        if (workspaceId) setTarget(workspaceId);
        return await run(args);
      });
    return define({ ...config, run: runWithEnv } as never);
  };
  return defineWithEnv as unknown as Define;
}

// The explicit annotations keep the emitted declarations expressible: the
// inferred overload type names politty internals that its package does not export.

/**
 * defineCommand with the global args type and the CLI deps as `args.$deps`, for the `tailor` CLI's own commands.
 * Use this for every command the SDK defines, parents included: a parent then declares the deps its subcommands read, and `runMain` and `runCommand` check the deps they pass.
 * Leaves `json` out of `run`'s arguments: commands read JSON mode from `logger.jsonMode`.
 */
export const defineAppCommand: ReturnType<
  typeof createDefineCommand<Omit<CommonArgsType, "json">, CliDeps>
> = withNamedWorkspaceEnv(createDefineCommand<Omit<CommonArgsType, "json">, CliDeps>());

/**
 * defineCommand with global args type (CommonArgsType).
 * Use this for leaf commands with `run` to get type-safe access to global args.
 * Parent commands with only `subCommands` can use `defineCommand` from politty directly.
 * A command that takes `--workspace-id` runs with `TAILOR_PLATFORM_WORKSPACE_ID` set to the workspace it targets, so that the config it loads can read it.
 */
export const definePublicAppCommand: ReturnType<typeof createDefineCommand<CommonArgsType>> =
  withNamedWorkspaceEnv(createDefineCommand<CommonArgsType>());
