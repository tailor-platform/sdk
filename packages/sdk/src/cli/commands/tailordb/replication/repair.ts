import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { confirmationArgs, recoveryContextArgs, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError, formatCommandHint } from "#/cli/errors/errors";
import { cliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { prompt } from "#/cli/ui/prompt";
import { replicationNotFoundError } from "./status";

export const repairCommand = defineAppCommand({
  name: "repair",
  description: "Rewrite tables of a TailorDB replication from their records.",
  notes:
    "Without `--type`, rewrites the tables in `ERROR`, such as a table deleted or replaced in BigQuery. With `--type`, rewrites those types' tables in any state but `PENDING` or `BACKFILLING`, and asks for confirmation first, since each table is copied again in full. The tables go to `PENDING`, and are rewritten shortly after; follow them with `tailor tailordb replication status`. The replication must be enabled, and its destination must have access to its dataset.",
  args: z.strictObject({
    ...workspaceArgs,
    ...confirmationArgs,
    name: arg(z.string(), {
      positional: true,
      description: "Replication name",
    }),
    type: arg(z.string().array().default([]), {
      alias: "t",
      description: "Type whose table to rewrite; repeat for several",
    }),
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const { client, workspaceId } = await loadOperatorWorkspaceContext(cliDeps(args), {
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });
    const typeNames = [...new Set(args.type)];

    if (typeNames.length > 0 && !args.yes) {
      const confirmed = await prompt.confirm({
        message: `This will copy the tables of ${typeNames.join(", ")} in replication "${args.name}" again in full. Continue?`,
        default: false,
      });
      if (!confirmed) {
        throw CLIError({
          code: "TAILORDB_REPLICATION_REPAIR_CANCELLED",
          message: "Repair cancelled.",
        });
      }
    }

    let repaired: string[];
    try {
      ({ typeNames: repaired } = await client.repairTailorDBReplication({
        workspaceId,
        name: args.name,
        typeNames,
      }));
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw replicationNotFoundError(args.name, error);
      }
      throw error;
    }

    if (repaired.length === 0) {
      const statusHint = formatCommandHint({
        command: "tailor",
        args: [
          "tailordb",
          "replication",
          "status",
          args.name,
          ...recoveryContextArgs({ workspaceId, profile: args.profile }),
        ],
      });
      logger.info(
        `No table of replication "${args.name}" was queued by this call. Check ${statusHint}.`,
      );
    } else {
      logger.success(
        `Tables of ${repaired.join(", ")} in replication "${args.name}" are waiting to be rewritten.`,
      );
    }
    printMutationResult({
      changed: repaired.length > 0,
      workspaceId,
      name: args.name,
      typeNames: repaired,
    });
  },
});
