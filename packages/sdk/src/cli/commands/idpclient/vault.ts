import { idpClientSecretName, idpClientVaultName } from "#/cli/deploy/idp";
import { getOrNull, type OperatorClient } from "#/cli/platform/client";
import type { IdPClientRef } from "./resolve";

export interface WriteClientSecretToVaultParams {
  client: OperatorClient;
  workspaceId: string;
  target: IdPClientRef;
  clientSecret: string;
}

/** Whether the vault `tailor deploy` keeps for the IdP client received the secret. */
export type VaultWriteResult = "updated" | "no-vault";

/**
 * Write an IdP client's secret to the vault `tailor deploy` keeps for it, which the builtin IdP of
 * an Auth service reads. A client without that vault was not deployed by the SDK and is left alone.
 * @param params - Client, workspace, IdP client, and its secret
 * @returns Whether the vault was updated
 */
export async function writeClientSecretToVault(
  params: WriteClientSecretToVaultParams,
): Promise<VaultWriteResult> {
  const { client, workspaceId, target, clientSecret } = params;
  const secretmanagerVaultName = idpClientVaultName(target.namespaceName, target.name);
  const secretmanagerSecretName = idpClientSecretName(target.namespaceName, target.name);
  const vault = await getOrNull(() =>
    client.getSecretManagerVault({ workspaceId, secretmanagerVaultName }),
  );
  if (!vault) return "no-vault";

  const request = {
    workspaceId,
    secretmanagerVaultName,
    secretmanagerSecretName,
    secretmanagerSecretValue: clientSecret,
  };
  const updated = await getOrNull(() => client.updateSecretManagerSecret(request));
  if (!updated) await client.createSecretManagerSecret(request);
  return "updated";
}
