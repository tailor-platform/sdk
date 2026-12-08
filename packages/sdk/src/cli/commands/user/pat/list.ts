import { z } from "zod";
import { paginationArgs, toPageDirection, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { fetchPaged } from "#/cli/platform/client";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { humanizeRelativeTime } from "#/cli/ui/format";
import { logger } from "#/cli/ui/logger";
import ml from "#/utils/multiline";
import { omitUndefined } from "#/utils/omit-undefined";
import { transformPersonalAccessToken, type PersonalAccessTokenInfo } from "./transform";
import { createPatOperatorClient } from "./user";

export const listCommand = defineAppCommand({
  name: "list",
  description: "List all personal access tokens.",
  args: z.strictObject({ ...paginationArgs(), profile: workspaceArgs.profile }),
  run: async (args) => {
    const jsonOutput = logger.jsonMode;
    const client = await createPatOperatorClient(args.profile);

    const pageDirection = toPageDirection(args.order);
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      fetchPaged(
        async (pageToken, pageSize) => {
          const { personalAccessTokens, nextPageToken } = await client.listPersonalAccessTokens(
            omitUndefined({
              pageToken,
              pageSize,
              pageDirection,
            }),
          );
          return [personalAccessTokens, nextPageToken];
        },
        { limit },
      ),
    );
    const pats = listed.items;

    if (pats.length === 0) {
      logger.info(ml`
        No personal access tokens found.
        Please create a token using 'tailor user pat create' command.
      `);
      if (!jsonOutput) {
        return;
      }
    }

    const patInfos: PersonalAccessTokenInfo[] = pats.map(transformPersonalAccessToken);
    logger.out(patInfos, {
      display: {
        scopes: (value) => (value as string[]).join("/"),
        lastUsedAt: (value) => (value === null ? "never" : humanizeRelativeTime(value as Date)),
      },
    });
    await reportTruncation(listed, args.limit);
  },
});
