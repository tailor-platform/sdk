import { arg } from "@politty/zod";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { cliDeps } from "#/cli/platform/deps";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { createNotificationClient } from "./client";
import { rethrowNotificationError } from "./errors";

export const dismissCommand = defineAppCommand({
  name: "dismiss",
  description: "Remove a notification from your inbox.",
  args: z.strictObject({
    id: arg(z.uuid(), {
      positional: true,
      description: "Notification ID",
    }),
    profile: workspaceArgs.profile,
  }),
  run: async (args) => {
    // Dismissing cannot be undone, so a read-only profile refuses it here.
    await assertWritable({ profile: args.profile });
    const client = await createNotificationClient(cliDeps(args), args.profile);

    try {
      await client.dismissMyNotification({ notificationId: args.id });
    } catch (error) {
      rethrowNotificationError(args.id, error);
    }

    logger.success(`Notification "${args.id}" dismissed.`);
    printMutationResult({ changed: true, id: args.id });
  },
});
