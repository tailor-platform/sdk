import { arg } from "@politty/zod";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions, signalOption, uuidOption } from "#/cli/args/parse-options";
import { type CallScope, withCallSignal } from "#/cli/platform/call-signal";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { appHealthInfo, type AppHealthInfo } from "./transform";

// strip unknown keys
const healthOptionsSchema = z.object({
  workspaceId: uuidOption("workspaceId", "workspace-id").optional(),
  profile: z.string().optional(),
  name: z.string().min(1, { message: "name is required" }),
  /** Stops the call, rejecting with the signal's reason. */
  signal: signalOption(),
});

export type HealthOptions = z.input<typeof healthOptionsSchema>;

async function loadOptions(deps: CliDeps, options: HealthOptions, call: CallScope) {
  const validated = parseOptions(healthOptionsSchema, options);

  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: validated.profile,
    workspaceId: validated.workspaceId,
    call,
  });

  return {
    client,
    workspaceId,
    name: validated.name,
  };
}

/**
 * Get application schema health status.
 * @param options - Health check options
 * @returns Application health information
 */
export async function getAppHealth(options: HealthOptions): Promise<AppHealthInfo> {
  return await getAppHealthWith(defaultCliDeps, options);
}

async function getAppHealthWith(deps: CliDeps, options: HealthOptions): Promise<AppHealthInfo> {
  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId, name } = await loadOptions(deps, options, call);

    const response = await client.getApplicationSchemaHealth({
      workspaceId,
      applicationName: name,
    });

    return appHealthInfo(name, response);
  });
}

export const healthCommand = defineAppCommand({
  name: "health",
  description: "Check application schema health",
  args: z.strictObject({
    ...workspaceArgs,
    name: arg(z.string(), {
      description: "Application name",
      alias: "n",
    }),
  }),
  run: async (args) => {
    const health = await getAppHealthWith(cliDeps(args), {
      workspaceId: args["workspace-id"],
      profile: args.profile,
      name: args.name,
    });

    logger.out(health);
  },
});
