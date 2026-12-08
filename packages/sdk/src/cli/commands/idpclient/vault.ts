import { idpClientSecretName, idpClientVaultName } from "#/cli/deploy/idp";
import { CLIError } from "#/cli/errors/errors";
import { getOrNull, type OperatorClient } from "#/cli/platform/client";
import { logger } from "#/cli/ui/logger";
import type { IdPClientRef } from "./resolve";

export interface WriteClientSecretToVaultParams {
  client: OperatorClient;
  workspaceId: string;
  target: IdPClientRef;
  clientSecret: string;
}

/** Whether the vault `tailor deploy` keeps for the IdP client received the secret. */
export type VaultWriteResult = "updated" | "no-vault";

export interface VaultWriteOutcome {
  vault: VaultWriteResult;
  /** The secret the vault holds, or the one passed in when there is no vault. */
  clientSecret: string;
}

const MAX_VAULT_WRITES = 3;

/**
 * Write an IdP client's secret to the vault `tailor deploy` keeps for it, which the builtin IdP of
 * an Auth service reads. A client without that vault was not deployed by the SDK and is left alone.
 * After each write the client's current secret is read again, and written instead when another
 * rotation replaced it in between, so the vault ends up with the secret the client accepts.
 * @param params - Client, workspace, IdP client, and its secret
 * @returns Whether the vault was updated, and the secret it holds
 */
export async function writeClientSecretToVault(
  params: WriteClientSecretToVaultParams,
): Promise<VaultWriteOutcome> {
  const { client, workspaceId, target } = params;
  const secretmanagerVaultName = idpClientVaultName(target.namespaceName, target.name);
  const secretmanagerSecretName = idpClientSecretName(target.namespaceName, target.name);
  const vault = await getOrNull(() =>
    client.getSecretManagerVault({ workspaceId, secretmanagerVaultName }),
  );
  if (!vault) return { vault: "no-vault", clientSecret: params.clientSecret };

  let clientSecret = params.clientSecret;
  for (let attempt = 0; attempt < MAX_VAULT_WRITES; attempt++) {
    const request = {
      workspaceId,
      secretmanagerVaultName,
      secretmanagerSecretName,
      secretmanagerSecretValue: clientSecret,
    };
    const updated = await getOrNull(() => client.updateSecretManagerSecret(request));
    if (!updated) await client.createSecretManagerSecret(request);

    const { client: current } = await client.getIdPClient({
      workspaceId,
      namespaceName: target.namespaceName,
      name: target.name,
    });
    const currentSecret = current?.clientSecret ?? "";
    if (currentSecret === clientSecret) return { vault: "updated", clientSecret };
    logger.registerSecret(currentSecret);
    clientSecret = currentSecret;
  }
  throw CLIError({
    code: "IDP_CLIENT_SECRET_UNSETTLED",
    message: `The secret of IdP client "${target.namespaceName}/${target.name}" kept changing while it was written to the vault.`,
    details: "Another rotation of the same client is running.",
    context: { idpNamespace: target.namespaceName, idpClient: target.name },
  });
}
