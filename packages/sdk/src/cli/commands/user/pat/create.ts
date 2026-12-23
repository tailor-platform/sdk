import { arg } from "@politty/zod";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { internalError } from "#/cli/errors/errors";
import { cliDeps } from "#/cli/platform/deps";
import { logger } from "#/cli/ui/logger";
import { getScopesFromWriteFlag, printCreatedToken } from "./transform";
import { createPatOperatorClient } from "./user";

export const createCommand = defineAppCommand({
  name: "create",
  description: "Create a new personal access token.",
  args: z.strictObject({
    name: arg(z.string(), {
      positional: true,
      description: "Token name",
    }),
    write: arg(z.boolean().default(false), {
      alias: "W",
      description: "Grant write permission (default: read-only)",
    }),
    profile: workspaceArgs.profile,
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const client = await createPatOperatorClient(cliDeps(args), args.profile);

    const scopes = getScopesFromWriteFlag(args.write);
    const result = await client.createPersonalAccessToken({
      name: args.name,
      scopes,
    });

    if (!result.accessToken) {
      throw internalError("Failed to create personal access token");
    }
    logger.registerSecret(result.accessToken);

    printCreatedToken(args.name, result.accessToken, args.write, "created");
  },
});
