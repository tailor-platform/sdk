import { arg } from "@politty/zod";
import { z } from "zod";
import { confirmationArgs, SKIP_CONFIRMATION_SUGGESTION } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions, signalOption, uuidOption } from "#/cli/args/parse-options";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { type CallScope, withCallSignal } from "#/cli/platform/call-signal";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorClient } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { prompt } from "#/cli/ui/prompt";
import type { OperatorClient } from "#/cli/platform/client";

// strip unknown keys
const restoreWorkspaceOptionsSchema = z.object({
  workspaceId: uuidOption("workspaceId", "workspace-id"),
  /**
   * Stops the call before it restores the workspace, rejecting with the signal's reason; once that
   * request is sent, the call finishes.
   */
  signal: signalOption(),
});

export type RestoreWorkspaceOptions = z.input<typeof restoreWorkspaceOptionsSchema>;

/** The workspace {@link restoreWorkspace} restored. */
export type RestoreWorkspaceResult = {
  changed: true;
  workspaceId: string;
};

async function loadOptions(deps: CliDeps, options: RestoreWorkspaceOptions, call?: CallScope) {
  const validated = parseOptions(restoreWorkspaceOptionsSchema, options);

  const client = await loadOperatorClient(deps, { call });

  return {
    client,
    workspaceId: validated.workspaceId,
  };
}

async function restoreLoadedWorkspace(
  client: OperatorClient,
  workspaceId: string,
): Promise<RestoreWorkspaceResult> {
  await client.restoreWorkspace({
    workspaceId,
  });
  return { changed: true, workspaceId };
}

/**
 * Restore a deleted workspace by ID.
 * @param options - Workspace restore options
 * @returns The restored workspace
 */
export async function restoreWorkspace(
  options: RestoreWorkspaceOptions,
): Promise<RestoreWorkspaceResult> {
  return restoreWorkspaceWith(defaultCliDeps, options);
}

/**
 * {@link restoreWorkspace} with the given Platform access.
 * @param deps - Platform access
 * @param options - Workspace restore options
 * @returns The restored workspace
 */
export async function restoreWorkspaceWith(
  deps: CliDeps,
  options: RestoreWorkspaceOptions,
): Promise<RestoreWorkspaceResult> {
  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId } = await loadOptions(deps, options, call);

    return await restoreLoadedWorkspace(client, workspaceId);
  });
}

export const restoreCommand = defineAppCommand({
  name: "restore",
  description: "Restore a deleted workspace",
  args: z.strictObject({
    "workspace-id": arg(z.string(), {
      alias: "w",
      description: "Workspace ID",
    }),
    ...confirmationArgs,
  }),
  run: async (args) => {
    await assertWritable();
    const { client, workspaceId } = await loadOptions(cliDeps(args), {
      workspaceId: args["workspace-id"],
    });

    if (!args.yes) {
      const confirmation = await prompt.text({
        message: `Are you sure you want to restore workspace "${workspaceId}"? (yes/no):`,
        suggestion: SKIP_CONFIRMATION_SUGGESTION,
      });
      if (confirmation !== "yes") {
        throw CLIError({
          code: "WORKSPACE_RESTORATION_CANCELLED",
          message: "Workspace restoration cancelled.",
          suggestion:
            'Run the command again and type "yes" to confirm, or pass --yes to skip the confirmation.',
        });
      }
    }

    const result = await restoreLoadedWorkspace(client, workspaceId);

    logger.success(`Workspace "${workspaceId}" restored successfully.`);
    printMutationResult(result);
  },
});
