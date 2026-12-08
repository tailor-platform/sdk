import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import {
  confirmationArgs,
  deploymentArgs,
  recoveryContextArgs,
  SKIP_CONFIRMATION_SUGGESTION,
} from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { type OperatorClient } from "#/cli/platform/client";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { prompt } from "#/cli/ui/prompt";
import { assertDefined } from "#/utils/assert";
import { resolveIdPClientTarget, type IdPClientRef } from "./resolve";
import {
  assertVaultNotShared,
  writeClientSecretToVault,
  type VaultWriteOutcome,
  type VaultWriteResult,
} from "./vault";

interface RotatedIdPClientSecret {
  idpNamespace: string;
  name: string;
  clientId: string;
  clientSecret: string;
  vault: VaultWriteResult;
}

const ROTATION_REJECTED_CODES: ReadonlySet<Code> = new Set([
  Code.InvalidArgument,
  Code.FailedPrecondition,
  Code.PermissionDenied,
  Code.Unauthenticated,
]);

interface CurrentClientSecretParams {
  client: OperatorClient;
  workspaceId: string;
  target: IdPClientRef;
}

async function currentClientSecret(params: CurrentClientSecretParams): Promise<string | undefined> {
  const { client, workspaceId, target } = params;
  try {
    const { client: idpClient } = await client.getIdPClient({
      workspaceId,
      namespaceName: target.namespaceName,
      name: target.name,
    });
    if (!idpClient) return undefined;
    logger.registerSecret(idpClient.clientSecret);
    return idpClient.clientSecret;
  } catch {
    return undefined;
  }
}

export const rotateSecretCommand = defineAppCommand({
  name: "rotate-secret",
  description: "Replace an IdP client's client secret, keeping its client ID.",
  notes:
    "The old secret stops working at once. Tokens already issued to the client are not revoked. When the client was deployed by `tailor deploy`, the new secret is also written to the vault its Auth service's builtin IdP reads, so logins keep working. If that write fails, the new secret is still printed and the command exits with an error; run `resync-secret` to write the vault again without rotating. The new secret is printed only once.",
  args: z.strictObject({
    ...deploymentArgs,
    ...confirmationArgs,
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

    if (!args.yes) {
      const confirmation = await prompt.text({
        message: `Enter the IdP client name to confirm the secret rotation ("${args.name}"):`,
        suggestion: SKIP_CONFIRMATION_SUGGESTION,
      });
      if (confirmation !== args.name) {
        throw CLIError({
          code: "IDP_CLIENT_SECRET_ROTATION_CANCELLED",
          message: "Secret rotation cancelled: the entered name did not match.",
          suggestion:
            "Run the command again and enter the name exactly as shown, or pass --yes to skip the confirmation.",
        });
      }
    }

    const resyncNext = {
      command: "tailor",
      args: [
        "idpclient",
        "resync-secret",
        qualified,
        ...recoveryContextArgs({ profile: args.profile, workspaceId }),
      ],
    };

    let clientId: string;
    let clientSecret: string;
    try {
      const { client: idpClient } = await client.rotateIdPClientSecret({
        workspaceId,
        namespaceName: target.namespaceName,
        name: target.name,
      });
      const rotated = assertDefined(idpClient, "client missing in response");
      ({ clientId, clientSecret } = rotated);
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
      if (error instanceof ConnectError && ROTATION_REJECTED_CODES.has(error.code)) throw error;
      throw CLIError({
        code: "IDP_CLIENT_SECRET_ROTATION_UNCERTAIN",
        message: `Rotating the client secret of IdP client "${qualified}" failed, and the secret may have been replaced anyway.`,
        details:
          "If the rotation took effect, logins through the builtin IdP that uses this client fail until its vault holds the new secret.",
        suggestion:
          "Run resync-secret to write the client's current secret to the vault. Do not rotate again just to recover.",
        next: resyncNext,
        context: { idpNamespace: target.namespaceName, idpClient: target.name },
        cause: error,
      });
    }

    const base = { idpNamespace: target.namespaceName, name: target.name, clientId, clientSecret };
    let outcome: VaultWriteOutcome;
    try {
      outcome = await writeClientSecretToVault({ client, workspaceId, target, clientSecret });
    } catch (error) {
      const current = await currentClientSecret({ client, workspaceId, target });
      if (current !== undefined && current !== clientSecret) {
        logger.warn(
          `Another rotation replaced the secret of IdP client "${qualified}" while this one ran. The secret printed is the client's current one.`,
        );
      }
      logger.out({ ...base, clientSecret: current ?? clientSecret });
      throw CLIError({
        code: "IDP_CLIENT_VAULT_UPDATE_FAILED",
        message: `Client secret of IdP client "${qualified}" was rotated, but writing it to its vault failed.`,
        details:
          current === undefined
            ? "Logins through the builtin IdP that uses this client fail until the vault holds the new secret. The secret printed above is the one this rotation issued; the client's current secret could not be read to confirm it is still valid."
            : "Logins through the builtin IdP that uses this client fail until the vault holds the new secret. The client's current secret is printed above.",
        suggestion: "Run resync-secret to write the current secret to the vault without rotating.",
        next: resyncNext,
        context: { idpNamespace: target.namespaceName, idpClient: target.name },
        cause: error,
      });
    }

    logger.success(`Client secret of IdP client "${qualified}" rotated.`);
    if (outcome.clientSecret !== clientSecret) {
      logger.warn(
        `Another rotation replaced the secret of IdP client "${qualified}" while this one ran. The secret printed is the client's current one.`,
      );
    }
    if (outcome.vault === "no-vault") {
      logger.warn(
        `IdP client "${qualified}" has no vault kept by tailor deploy, so only the client was updated. Update every consumer of the client with the new secret.`,
      );
    }
    const result: RotatedIdPClientSecret = {
      ...base,
      clientSecret: outcome.clientSecret,
      vault: outcome.vault,
    };
    logger.out(result);
  },
});
