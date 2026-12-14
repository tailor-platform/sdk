import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions } from "#/cli/args/parse-options";
import { CLIError } from "#/cli/errors/errors";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { functionRegistryInfo, type FunctionRegistryInfo } from "./transform";

// strip unknown keys
const getFunctionRegistryOptionsSchema = z.object({
  workspaceId: z.uuid({ message: "workspace-id must be a valid UUID" }).optional(),
  profile: z.string().optional(),
  name: z.string().min(1, { message: "name is required" }),
});

export type GetFunctionRegistryOptions = z.input<typeof getFunctionRegistryOptionsSchema>;

async function loadOptions(deps: CliDeps, options: GetFunctionRegistryOptions) {
  const validated = parseOptions(getFunctionRegistryOptionsSchema, options);

  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: validated.profile,
    workspaceId: validated.workspaceId,
  });

  return {
    client,
    workspaceId,
    name: validated.name,
  };
}

/**
 * Get a function registry by name.
 * @param options - Function registry get options
 * @returns Function registry info
 */
export async function getFunctionRegistry(
  options: GetFunctionRegistryOptions,
): Promise<FunctionRegistryInfo> {
  return await getFunctionRegistryWith(defaultCliDeps, options);
}

/**
 * {@link getFunctionRegistry} with the given Platform access.
 * @param deps - Platform access
 * @param options - Function registry get options
 * @returns Function registry info
 */
export async function getFunctionRegistryWith(
  deps: CliDeps,
  options: GetFunctionRegistryOptions,
): Promise<FunctionRegistryInfo> {
  const { client, workspaceId, name } = await loadOptions(deps, options);

  const notFoundErrorMessage = `Function registry "${name}" not found.`;
  try {
    const response = await client.getFunctionRegistry({
      workspaceId,
      name,
    });

    if (!response.function) {
      throw CLIError({ code: "FUNCTION_NOT_FOUND", message: notFoundErrorMessage });
    }

    return functionRegistryInfo(response.function);
  } catch (error) {
    if (error instanceof ConnectError && error.code === Code.NotFound) {
      throw CLIError({ code: "FUNCTION_NOT_FOUND", message: notFoundErrorMessage, cause: error });
    }
    throw error;
  }
}

export const getCommand = defineAppCommand({
  name: "get",
  description: "Get a function registry by name",
  args: z.strictObject({
    ...workspaceArgs,
    name: arg(z.string(), {
      description: "Function name",
      alias: "n",
    }),
  }),
  run: async (args) => {
    const fn = await getFunctionRegistryWith(cliDeps(args), {
      workspaceId: args["workspace-id"],
      profile: args.profile,
      name: args.name,
    });

    logger.out(fn);
  },
});
