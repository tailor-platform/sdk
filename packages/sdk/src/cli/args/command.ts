import { createDefineCommand, extractFields } from "@politty/zod";
import { tryLoadWorkspaceId, withWorkspaceSelection } from "#/cli/platform/context";
import { readRawEnv, withTargetWorkspaceEnv } from "./env-vars";
import type { CliDeps } from "#/cli/platform/deps";
import type { CommonArgsType } from "./args";

interface WorkspaceSelectionArgs {
  "workspace-id"?: string | undefined;
  profile?: string | undefined;
  $source: (name: string) => string;
}

interface RunnableCommandConfig {
  args?: Parameters<typeof extractFields>[0] | undefined;
  run?: ((args: WorkspaceSelectionArgs) => unknown) | undefined;
}

/**
 * Make commands that take `--workspace-id` or `--profile` run with what was typed for them recorded,
 * so that a typed profile has to agree with `TAILOR_PLATFORM_WORKSPACE_ID`. Those that take
 * `--workspace-id` also run with the variable set to the workspace that the option, the variable, or
 * the profile names, so that the config they load can read it. A selection that names no usable
 * workspace is left to the command to report.
 * @param define - Function that defines a command
 * @returns The function that defines the command to run this way
 */
function withWorkspaceArgs<Define extends (config: never) => unknown>(define: Define): Define {
  const defineWithSelection = (config: RunnableCommandConfig) => {
    const { args: schema, run } = config;
    const names = new Set(schema && extractFields(schema).fields.map(({ name }) => name));
    const takesWorkspaceId = names.has("workspace-id");
    if (!run || !(takesWorkspaceId || names.has("profile"))) return define(config as never);
    const runWithSelection = (args: WorkspaceSelectionArgs) => {
      const variable = readRawEnv("TAILOR_PLATFORM_WORKSPACE_ID");
      const isVariable =
        args.$source("workspace-id") === "env" && args["workspace-id"] === variable;
      if (isVariable && !variable) args["workspace-id"] = undefined;
      const options = { workspaceId: args["workspace-id"], profile: args.profile };
      const given = {
        workspaceId: isVariable ? undefined : options.workspaceId,
        profile: args.$source("profile") === "cli" ? options.profile : undefined,
      };
      const runWithEnv = () =>
        withTargetWorkspaceEnv(async (setTarget) => {
          const workspaceId = await tryLoadWorkspaceId(options).catch(() => undefined);
          if (workspaceId) setTarget(workspaceId);
          return await run(args);
        });
      return withWorkspaceSelection(
        options,
        takesWorkspaceId ? runWithEnv : () => run(args),
        given,
      );
    };
    return define({ ...config, run: runWithSelection } as never);
  };
  return defineWithSelection as unknown as Define;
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
> = withWorkspaceArgs(createDefineCommand<Omit<CommonArgsType, "json">, CliDeps>());

/**
 * defineCommand with global args type (CommonArgsType).
 * Use this for leaf commands with `run` to get type-safe access to global args.
 * Parent commands with only `subCommands` can use `defineCommand` from politty directly.
 * A command that takes `--workspace-id` runs with `TAILOR_PLATFORM_WORKSPACE_ID` set to the workspace it targets, so that the config it loads can read it.
 */
export const definePublicAppCommand: ReturnType<typeof createDefineCommand<CommonArgsType>> =
  withWorkspaceArgs(createDefineCommand<CommonArgsType>());
