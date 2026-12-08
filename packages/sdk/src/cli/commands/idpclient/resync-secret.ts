import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { deploymentArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { assertDefined } from "#/utils/assert";
import { resolveIdPClientTarget } from "./resolve";
import { assertVaultNotShared, writeClientSecretToVault } from "./vault";

export const resyncSecretCommand = defineAppCommand({
  name: "resync-secret",
  description:
    "Write an IdP client's current secret to the vault tailor deploy keeps for it, without rotating.",
  notes:
    "Use it when `rotate-secret` rotated the secret but could not write it to the vault. Running it again changes nothing further.",
  args: z.strictObject({
    ...deploymentArgs,
    name: arg(z.string(), {
      positional: true,
      description:
        "IdP client name, or `<idp>/<name>` to name its IdP service too. Without a config file, `<idp>/<name>` is required.",
    }),
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const { client, workspaceId } = await loadOperatorWorkspaceContext({
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });
    const target = await resolveIdPClientTarget(args.name, args.config);
    const qualified = `${target.namespaceName}/${target.name}`;

    await assertVaultNotShared({ client, workspaceId, target });

    let clientSecret: string;
    try {
      const { client: idpClient } = await client.getIdPClient({
        workspaceId,
        namespaceName: target.namespaceName,
        name: target.name,
      });
      clientSecret = assertDefined(idpClient, "client missing in response").clientSecret;
      logger.registerSecret(clientSecret);
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "IDP_CLIENT_NOT_FOUND",
          message: `IdP client "${qualified}" not found.`,
          context: { idpNamespace: target.namespaceName, idpClient: target.name },
          cause: error,
        });
      }
      throw error;
    }

    const { vault } = await writeClientSecretToVault({ client, workspaceId, target, clientSecret });
    if (vault === "no-vault") {
      throw CLIError({
        code: "IDP_CLIENT_VAULT_NOT_FOUND",
        message: `IdP client "${qualified}" has no vault kept by tailor deploy.`,
        details: "Only IdP clients deployed by tailor deploy have a vault to resync.",
        context: { idpNamespace: target.namespaceName, idpClient: target.name },
      });
    }

    logger.success(`Vault of IdP client "${qualified}" holds its current secret.`);
    printMutationResult({
      changed: true,
      workspaceId,
      idpNamespace: target.namespaceName,
      name: target.name,
    });
  },
});
