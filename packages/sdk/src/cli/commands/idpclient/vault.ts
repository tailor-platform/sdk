import { GetIdPClientRequestSchema } from "@tailor-platform/tailor-proto/idp_pb";
import {
  GetSecretManagerVaultRequestSchema,
  UpdateSecretManagerSecretRequestSchema,
} from "@tailor-platform/tailor-proto/secret_manager_pb";
import { idpClientSecretName, idpClientVaultName } from "#/cli/deploy/idp";
import { CLIError } from "#/cli/errors/errors";
import { getOrNull, type OperatorClient } from "#/cli/platform/client";
import { logger } from "#/cli/ui/logger";
import { requestFieldViolations } from "#/parser/proto-rules";
import type { IdPClientRef } from "./resolve";
import type { DescField } from "@bufbuild/protobuf";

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

function isValidField(field: DescField, value: string): boolean {
  return requestFieldViolations([field], value).length === 0;
}

export interface AssertVaultNotSharedParams {
  client: OperatorClient;
  workspaceId: string;
  target: IdPClientRef;
}

/**
 * Reject an IdP client whose vault name another existing IdP client also maps to. The vault name
 * joins the IdP service and client names with a hyphen, so `a/b-c` and `a-b/c` share one vault, and
 * writing it for one would replace the secret the other's builtin IdP reads.
 * @param params - Client, workspace, and IdP client
 */
export async function assertVaultNotShared(params: AssertVaultNotSharedParams): Promise<void> {
  const { client, workspaceId, target } = params;
  const joined = `${target.namespaceName}-${target.name}`;
  const others = [...joined.matchAll(/-/g)]
    .map(({ index }) => ({ namespaceName: joined.slice(0, index), name: joined.slice(index + 1) }))
    .filter(
      (ref) =>
        ref.namespaceName !== target.namespaceName &&
        isValidField(GetIdPClientRequestSchema.field.namespaceName, ref.namespaceName) &&
        isValidField(GetIdPClientRequestSchema.field.name, ref.name),
    );
  const existing = await Promise.all(
    others.map(async (ref) =>
      (await getOrNull(() => client.getIdPClient({ workspaceId, ...ref }))) ? ref : undefined,
    ),
  );
  const sharing = existing.filter((ref) => ref !== undefined);
  if (sharing.length === 0) return;
  const names = sharing.map((ref) => `${ref.namespaceName}/${ref.name}`);
  throw CLIError({
    code: "IDP_CLIENT_VAULT_AMBIGUOUS",
    message: `IdP client "${target.namespaceName}/${target.name}" shares its vault name with ${names.join(", ")}.`,
    details: `Both map to the vault "${idpClientVaultName(target.namespaceName, target.name)}", so writing it for one would replace the other's secret.`,
    suggestion: "Rename one of the IdP clients or IdP services so their vault names differ.",
    context: { idpNamespace: target.namespaceName, idpClient: target.name, sharedWith: names },
  });
}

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
  // Names too long for the vault or secret mean `tailor deploy` could not have stored the secret.
  const storable =
    isValidField(
      GetSecretManagerVaultRequestSchema.field.secretmanagerVaultName,
      secretmanagerVaultName,
    ) &&
    isValidField(
      UpdateSecretManagerSecretRequestSchema.field.secretmanagerSecretName,
      secretmanagerSecretName,
    );
  if (!storable) return { vault: "no-vault", clientSecret: params.clientSecret };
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
