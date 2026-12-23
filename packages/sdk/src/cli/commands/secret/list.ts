import { timestampDate } from "@bufbuild/protobuf/wkt";
import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";
import { type Order, paginationArgs, toPageDirection, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { CLIError } from "#/cli/errors/errors";
import { fetchPaged } from "#/cli/platform/client";
import { cliDeps, type CliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import { vaultArgs } from "./args";
import type { SecretManagerSecret } from "@tailor-platform/tailor-proto/secret_manager_resource_pb";

interface SecretListOptions {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  vaultName: string;
  order?: Order | undefined;
  limit?: number | undefined;
}

export interface SecretInfo {
  name: string;
  createdAt: Date | null;
  updatedAt: Date | null;
}

function secretInfo(secret: SecretManagerSecret): SecretInfo {
  return {
    name: secret.name,
    createdAt: secret.createTime ? timestampDate(secret.createTime) : null,
    updatedAt: secret.updateTime ? timestampDate(secret.updateTime) : null,
  };
}

/**
 * List secrets in a Secret Manager vault.
 * @param deps - Platform access
 * @param options - Secret listing options
 * @returns List of secrets
 */
async function secretList(deps: CliDeps, options: SecretListOptions): Promise<SecretInfo[]> {
  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: options.profile,
    workspaceId: options.workspaceId,
  });

  const pageDirection = toPageDirection(options.order);
  const secrets = await fetchPaged(
    async (pageToken, pageSize) => {
      const { secrets, nextPageToken } = await client.listSecretManagerSecrets(
        omitUndefined({
          workspaceId,
          secretmanagerVaultName: options.vaultName,
          pageToken,
          pageSize,
          pageDirection,
        }),
      );
      return [secrets, nextPageToken];
    },
    { limit: options.limit },
  );

  return secrets.map(secretInfo);
}

export const listSecretCommand = defineAppCommand({
  name: "list",
  description: "List all secrets in a vault.",
  args: z.strictObject({
    ...workspaceArgs,
    ...vaultArgs,
    ...paginationArgs(),
  }),
  run: async (args) => {
    const deps = cliDeps(args);
    try {
      const listed = await fetchWithinLimit(args.limit, (limit) =>
        secretList(deps, {
          workspaceId: args["workspace-id"],
          profile: args.profile,
          vaultName: args["vault-name"],
          order: args.order,
          limit,
        }),
      );
      const secrets = listed.items;
      logger.out(secrets);
      await reportTruncation(listed, args.limit);
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "VAULT_NOT_FOUND",
          message: `Vault "${args["vault-name"]}" not found.`,
          cause: error,
        });
      }
      throw error;
    }
  },
});
