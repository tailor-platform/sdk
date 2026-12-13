import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions } from "#/cli/args/parse-options";
import { CLIError } from "#/cli/errors/errors";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { fetchWorkspaceExpiry, reportedExpiry, type ReportedExpiry } from "#/cli/workspace/expiry";
import {
  workspaceDetailsWithFolderName,
  workspaceNameTransformer,
  type WorkspaceDetails,
} from "#/cli/workspace/transform";

// strip unknown keys
const getWorkspaceOptionsSchema = z.object({
  workspaceId: z.uuid({ message: "workspace-id must be a valid UUID" }).optional(),
  profile: z.string().optional(),
});

export type GetWorkspaceOptions = z.input<typeof getWorkspaceOptionsSchema>;

async function loadOptions(deps: CliDeps, options: GetWorkspaceOptions) {
  const validated = parseOptions(getWorkspaceOptionsSchema, options);

  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: validated.profile,
    workspaceId: validated.workspaceId,
  });

  return {
    client,
    workspaceId,
  };
}

/** A workspace's details, plus the prune expiry it records. */
export type WorkspaceDetailsWithExpiry = WorkspaceDetails & { expiresAt: ReportedExpiry };

/**
 * Get detailed information about a workspace.
 * @param options - Workspace get options
 * @returns Workspace details
 */
export async function getWorkspace(
  options: GetWorkspaceOptions,
): Promise<WorkspaceDetailsWithExpiry> {
  return await getWorkspaceWith(defaultCliDeps, options);
}

/**
 * {@link getWorkspace} with the given Platform access.
 * @param deps - Platform access
 * @param options - Workspace get options
 * @returns Workspace details
 */
export async function getWorkspaceWith(
  deps: CliDeps,
  options: GetWorkspaceOptions,
): Promise<WorkspaceDetailsWithExpiry> {
  const { client, workspaceId } = await loadOptions(deps, options);

  const response = await client.getWorkspace({
    workspaceId,
  });

  if (!response.workspace) {
    throw CLIError({
      code: "WORKSPACE_NOT_FOUND",
      message: `Workspace "${workspaceId}" not found.`,
    });
  }

  const [details, expiry] = await Promise.all([
    workspaceDetailsWithFolderName(client, response.workspace),
    fetchWorkspaceExpiry(client, workspaceId, new Date()),
  ]);

  return { ...details, expiresAt: reportedExpiry(expiry) };
}

export const getCommand = defineAppCommand({
  name: "get",
  description: "Show detailed information about a workspace",
  args: z.strictObject({
    ...workspaceArgs,
  }),
  run: async (args) => {
    const workspace = await getWorkspaceWith(cliDeps(args), {
      workspaceId: args["workspace-id"],
      profile: args.profile,
    });

    logger.out(workspace, {
      display: { name: workspaceNameTransformer, folderName: null },
    });
  },
});
