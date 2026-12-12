import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions } from "#/cli/args/parse-options";
import { assertWritable } from "#/cli/args/readonly-guard";
import { cliDeps, type CliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { clearWorkspaceExpiry } from "#/cli/workspace/expiry";

// strip unknown keys
const clearTtlOptionsSchema = z.object({
  workspaceId: z.uuid({ message: "workspace-id must be a valid UUID" }).optional(),
  profile: z.string().optional(),
});

type ClearTtlOptions = z.input<typeof clearTtlOptionsSchema>;

interface ClearedExpiry {
  workspaceId: string;
  changed: boolean;
}

/**
 * Drop a workspace's recorded prune expiry.
 *
 * A workspace recording no expiry is never deleted by `prune --expired`.
 * @param deps - Platform access
 * @param options - Clear options
 * @returns The workspace, and whether an expiry label was removed
 */
async function clearWorkspaceTtl(deps: CliDeps, options: ClearTtlOptions): Promise<ClearedExpiry> {
  const validated = parseOptions(clearTtlOptionsSchema, options);
  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: validated.profile,
    workspaceId: validated.workspaceId,
  });

  const changed = await clearWorkspaceExpiry(client, workspaceId);
  return { workspaceId, changed };
}

export const clearCommand = defineAppCommand({
  name: "clear",
  description: "Drop a workspace's recorded prune expiry.",
  notes: `
    A workspace recording no expiry is never deleted by \`workspace prune --expired\`. Clearing an expiry the workspace does not record succeeds without changing anything.
  `,
  args: z.strictObject({
    ...workspaceArgs,
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const { workspaceId, changed } = await clearWorkspaceTtl(cliDeps(args), {
      workspaceId: args["workspace-id"],
      profile: args.profile,
    });

    logger.success("Workspace records no prune expiry.");
    printMutationResult({ changed, workspaceId, expiresAt: null });
  },
});
