import { timestampDate } from "@bufbuild/protobuf/wkt";
import { z } from "zod";
import { type Order, paginationArgs, toPageDirection, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { fetchPaged } from "#/cli/platform/client";
import { cliDeps, type CliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";
import type { SecretManagerVault } from "@tailor-platform/tailor-proto/secret_manager_resource_pb";

interface VaultListOptions {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  order?: Order | undefined;
  limit?: number | undefined;
}

export interface VaultInfo {
  name: string;
  createdAt: Date | null;
  updatedAt: Date | null;
}

function vaultInfo(vault: SecretManagerVault): VaultInfo {
  return {
    name: vault.name,
    createdAt: vault.createTime ? timestampDate(vault.createTime) : null,
    updatedAt: vault.updateTime ? timestampDate(vault.updateTime) : null,
  };
}

/**
 * List Secret Manager vaults in the workspace.
 * @param deps - Platform access
 * @param options - Vault listing options
 * @returns List of vaults
 */
async function vaultList(deps: CliDeps, options?: VaultListOptions): Promise<VaultInfo[]> {
  const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
    profile: options?.profile,
    workspaceId: options?.workspaceId,
  });

  const pageDirection = toPageDirection(options?.order);
  const vaults = await fetchPaged(
    async (pageToken, pageSize) => {
      const { vaults, nextPageToken } = await client.listSecretManagerVaults(
        omitUndefined({
          workspaceId,
          pageToken,
          pageSize,
          pageDirection,
        }),
      );
      return [vaults, nextPageToken];
    },
    { limit: options?.limit },
  );

  return vaults.map(vaultInfo);
}

export const listCommand = defineAppCommand({
  name: "list",
  description: "List all Secret Manager vaults in the workspace.",
  args: z.strictObject({
    ...workspaceArgs,
    ...paginationArgs(),
  }),
  run: async (args) => {
    const deps = cliDeps(args);
    const listed = await fetchWithinLimit(args.limit, (limit) =>
      vaultList(deps, {
        workspaceId: args["workspace-id"],
        profile: args.profile,
        order: args.order,
        limit,
      }),
    );
    const vaults = listed.items;

    logger.out(vaults);
    await reportTruncation(listed, args.limit);
  },
});
