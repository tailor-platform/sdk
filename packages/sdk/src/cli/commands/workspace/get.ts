import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions, signalOption, uuidOption } from "#/cli/args/parse-options";
import { type CallScope, withCallSignal } from "#/cli/platform/call-signal";
import { getOrThrow } from "#/cli/platform/client";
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
  workspaceId: uuidOption("workspaceId", "workspace-id").optional(),
  profile: z.string().optional(),
  /** Stops the call, rejecting with the signal's reason. */
  signal: signalOption(),
});

export type GetWorkspaceOptions = z.input<typeof getWorkspaceOptionsSchema>;

async function loadOptions(deps: CliDeps, options: GetWorkspaceOptions, call: CallScope) {
  const validated = parseOptions(getWorkspaceOptionsSchema, options);

  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: validated.profile,
    workspaceId: validated.workspaceId,
    call,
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
  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId } = await loadOptions(deps, options, call);

    const workspace = await getOrThrow(
      async () => (await client.getWorkspace({ workspaceId })).workspace,
      {
        code: "WORKSPACE_NOT_FOUND",
        message: `Workspace "${workspaceId}" not found.`,
        context: { workspaceId },
      },
    );

    const [details, expiry] = await Promise.all([
      workspaceDetailsWithFolderName(client, workspace),
      fetchWorkspaceExpiry(client, workspaceId),
    ]);

    return { ...details, expiresAt: reportedExpiry(expiry) };
  });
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
