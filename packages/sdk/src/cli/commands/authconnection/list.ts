import { timestampDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";
import { paginationArgs, toPageDirection, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { fetchPaged } from "#/cli/platform/client";
import { cliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import type { AuthConnection } from "@tailor-platform/tailor-proto/auth_resource_pb";

interface ConnectionInfo {
  name: string;
  type: string;
  providerUrl: string;
  issuerUrl: string;
  clientId: string;
  authUrl: string;
  tokenUrl: string;
  createdAt: Date | null;
}

function connectionInfo(connection: AuthConnection): ConnectionInfo {
  const oauth2 = connection.config.case === "oauth2" ? connection.config.value : undefined;
  return {
    name: connection.name,
    type: connection.config.case ?? "unknown",
    providerUrl: oauth2?.providerUrl ?? "",
    issuerUrl: oauth2?.issuerUrl ?? "",
    clientId: oauth2?.clientId ?? "",
    authUrl: oauth2?.authUrl ?? "",
    tokenUrl: oauth2?.tokenUrl ?? "",
    createdAt: connection.createdAt ? timestampDate(connection.createdAt) : null,
  };
}

export const listAuthConnectionCommand = defineAppCommand({
  name: "list",
  description: "List all auth connections.",
  args: z.strictObject({ ...workspaceArgs, ...paginationArgs() }),
  run: async (args) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(cliDeps(args), {
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });

    try {
      const pageDirection = toPageDirection(args.order);
      const listed = await fetchWithinLimit(args.limit, (limit) =>
        fetchPaged(
          async (pageToken, pageSize) => {
            const { connections, nextPageToken } = await client.listAuthConnections(
              omitUndefined({
                workspaceId,
                pageToken,
                pageSize,
                pageDirection,
              }),
            );
            return [connections, nextPageToken];
          },
          { limit },
        ),
      );
      logger.out(listed.items.map(connectionInfo));
      await reportTruncation(listed, args.limit);
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        logger.out([]);
        return;
      }
      throw error;
    }
  },
});
