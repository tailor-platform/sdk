import { arg } from "@politty/zod";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions } from "#/cli/args/parse-options";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { appHealthInfo, type AppHealthInfo } from "./transform";

// strip unknown keys
const healthOptionsSchema = z.object({
  workspaceId: z.uuid({ message: "workspace-id must be a valid UUID" }).optional(),
  profile: z.string().optional(),
  name: z.string().min(1, { message: "name is required" }),
});

export type HealthOptions = z.input<typeof healthOptionsSchema>;

async function loadOptions(deps: CliDeps, options: HealthOptions) {
  const validated = parseOptions(healthOptionsSchema, options);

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
 * Get application schema health status.
 * @param options - Health check options
 * @returns Application health information
 */
export async function getAppHealth(options: HealthOptions): Promise<AppHealthInfo> {
  return await getAppHealthWith(defaultCliDeps, options);
}

async function getAppHealthWith(deps: CliDeps, options: HealthOptions): Promise<AppHealthInfo> {
  const { client, workspaceId, name } = await loadOptions(deps, options);

  const response = await client.getApplicationSchemaHealth({
    workspaceId,
    applicationName: name,
  });

  return appHealthInfo(name, response);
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
