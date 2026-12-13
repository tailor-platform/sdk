import { arg } from "@politty/zod";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { parseOptions } from "#/cli/args/parse-options";
import { assertWritable } from "#/cli/args/readonly-guard";
import { cliDeps, type CliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { parseAge, ttlArg, ttlLimit } from "#/cli/workspace/age";
import { recordedExpiresAt, writeWorkspaceExpiry } from "#/cli/workspace/expiry";

// strip unknown keys
const setTtlOptionsSchema = z.object({
  workspaceId: z.uuid({ message: "workspace-id must be a valid UUID" }).optional(),
  profile: z.string().optional(),
  ttl: ttlArg,
});

type SetTtlOptions = z.input<typeof setTtlOptionsSchema>;

interface RecordedExpiry {
  workspaceId: string;
  expiresAt: Date;
  changed: boolean;
}

/**
 * Record a workspace's prune expiry, replacing whatever it recorded before.
 *
 * The expiry runs from now rather than from the workspace's creation, so a
 * duration shorter than the workspace's age still leaves it a full window.
 * @param deps - Platform access
 * @param options - Expiry options
 * @returns The workspace, the instant it becomes prunable, and whether that changed its expiry
 */
async function setWorkspaceTtl(deps: CliDeps, options: SetTtlOptions): Promise<RecordedExpiry> {
  const validated = parseOptions(setTtlOptionsSchema, options);
  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: validated.profile,
    workspaceId: validated.workspaceId,
  });

  const expiresAt = recordedExpiresAt(new Date(Date.now() + parseAge(validated.ttl)));
  const changed = await writeWorkspaceExpiry(client, workspaceId, expiresAt);
  return { workspaceId, expiresAt, changed };
}

export const setCommand = defineAppCommand({
  name: "set",
  description: "Record when a workspace becomes prunable, replacing any expiry it already records.",
  notes: `
    The expiry runs from now, not from when the workspace was created, so \`--ttl 24h\` always leaves a full day regardless of the workspace's age. Use this to give a restored workspace a new expiry, or to record one after \`workspace create --ttl\` failed to.

    This is not an auto-delete timer: it only makes the workspace eligible for \`workspace prune --expired\`, which still honors delete protection and its own filters.
  `,
  args: z.strictObject({
    ...workspaceArgs,
    ttl: arg(ttlArg, {
      description: `Time from now until the workspace becomes prunable, such as 30m, 24h, or 7d (${ttlLimit})`,
    }),
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const { workspaceId, expiresAt, changed } = await setWorkspaceTtl(cliDeps(args), {
      workspaceId: args["workspace-id"],
      profile: args.profile,
      ttl: args.ttl,
    });

    logger.success(`Workspace becomes prunable at ${expiresAt.toISOString()}.`);
    printMutationResult({ changed, workspaceId, expiresAt: expiresAt.toISOString() });
  },
});
