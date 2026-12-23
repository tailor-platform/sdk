import { Code, ConnectError } from "@connectrpc/connect";
import { GetIdPClientRequestSchema } from "@tailor-platform/tailor-proto/idp_pb";
import {
  GetSecretManagerVaultRequestSchema,
  UpdateSecretManagerSecretRequestSchema,
} from "@tailor-platform/tailor-proto/secret_manager_pb";
import { listAuthIDPConfigsTolerant } from "#/cli/deploy/auth-readers";
import { idpClientSecretName, idpClientVaultName } from "#/cli/deploy/idp";
import { CLIError } from "#/cli/errors/errors";
import { fetchAll, getOrNull, type OperatorClient } from "#/cli/platform/client";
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

interface VaultNames {
  secretmanagerVaultName: string;
  secretmanagerSecretName: string;
}

function vaultNames(target: IdPClientRef): VaultNames | undefined {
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
  return storable ? { secretmanagerVaultName, secretmanagerSecretName } : undefined;
}

function idpClientContext(target: IdPClientRef) {
  return { idpNamespace: target.namespaceName, idpClient: target.name };
}

async function currentIdPClientId(params: AssertVaultNotSharedParams): Promise<string> {
  const { client, workspaceId, target } = params;
  try {
    const { client: idpClient } = await client.getIdPClient({
      workspaceId,
      namespaceName: target.namespaceName,
      name: target.name,
    });
    return idpClient?.clientId ?? "";
  } catch (error) {
    if (error instanceof ConnectError && error.code === Code.NotFound) {
      throw CLIError({
        code: "IDP_CLIENT_NOT_FOUND",
        message: `IdP client "${target.namespaceName}/${target.name}" not found.`,
        context: idpClientContext(target),
        cause: error,
      });
    }
    throw error;
  }
}

interface IsVaultReadParams extends AssertVaultNotSharedParams {
  names: VaultNames;
}

async function isVaultReadByBuiltinIdP(params: IsVaultReadParams): Promise<boolean> {
  const { client, workspaceId, names } = params;
  const clientId = await currentIdPClientId(params);
  const authServices = await fetchAll(async (pageToken, pageSize) => {
    const { authServices, nextPageToken } = await client.listAuthServices({
      workspaceId,
      pageToken,
      pageSize,
    });
    return [authServices, nextPageToken];
  });
  const namespaces = authServices.flatMap((service) =>
    service.namespace?.name ? [service.namespace.name] : [],
  );
  const configs = (
    await Promise.all(
      namespaces.map((namespace) => listAuthIDPConfigsTolerant(client, workspaceId, namespace)),
    )
  ).flat();
  return configs.some((idpConfig) => {
    const config = idpConfig.config?.config;
    if (config?.case !== "oidc") return false;
    const { clientIdKey, clientSecretKey } = config.value;
    return (
      clientIdKey === clientId &&
      clientSecretKey?.vaultName === names.secretmanagerVaultName &&
      clientSecretKey.secretKey === names.secretmanagerSecretName
    );
  });
}

export interface ResolveVaultSyncParams extends AssertVaultNotSharedParams {
  /** Vault the operator named to write, which must be the one `tailor deploy` creates. */
  vaultName: string | undefined;
  /** The command to run again with `--vault-name` when the vault cannot be written on its own. */
  retry?: { command: string; args: string[] } | undefined;
}

/**
 * Decide whether to write an IdP client's secret to the vault `tailor deploy` creates for it. The
 * vault is written when an Auth service's built-in IdP reads the client's secret from it, or when
 * the operator names it. A vault nothing reads for the client may belong to something else, so it
 * is not written unless named.
 * @param params - Client, workspace, IdP client, and the vault the operator named
 * @returns Whether to write the vault
 */
export async function resolveVaultSync(params: ResolveVaultSyncParams): Promise<boolean> {
  const { client, workspaceId, target, vaultName } = params;
  const names = vaultNames(target);
  const expected = idpClientVaultName(target.namespaceName, target.name);
  if (vaultName !== undefined) {
    if (names && vaultName === names.secretmanagerVaultName) return true;
    throw CLIError({
      code: "IDP_CLIENT_VAULT_NAME_MISMATCH",
      message: `Vault "${vaultName}" is not the vault tailor deploy creates for IdP client "${target.namespaceName}/${target.name}".`,
      suggestion: names
        ? `Pass ${expected} as \`vaultName\` / \`--vault-name\`, or update other vaults with tailor secret update.`
        : "This client's names are too long for tailor deploy to create a vault for it, so omit `vaultName` / `--vault-name`.",
      context: { ...idpClientContext(target), vaultName },
    });
  }
  if (!names) return false;
  if (await isVaultReadByBuiltinIdP({ ...params, names })) return true;

  const vault = await getOrNull(() =>
    client.getSecretManagerVault({
      workspaceId,
      secretmanagerVaultName: names.secretmanagerVaultName,
    }),
  );
  if (!vault) return false;
  throw CLIError({
    code: "IDP_CLIENT_VAULT_UNREFERENCED",
    message: `No Auth service's built-in IdP reads the secret of IdP client "${target.namespaceName}/${target.name}" from vault "${names.secretmanagerVaultName}".`,
    details:
      "The vault has the name tailor deploy gives this client's vault, but it may be used for something else, so it is not written without being named.",
    suggestion: `Pass ${names.secretmanagerVaultName} as \`vaultName\` / \`--vault-name\` to write the secret to it.`,
    ...(params.retry && {
      next: {
        command: params.retry.command,
        args: [...params.retry.args, "--vault-name", names.secretmanagerVaultName],
      },
    }),
    context: { ...idpClientContext(target), vaultName: names.secretmanagerVaultName },
  });
}

/**
 * Write an IdP client's secret to the vault `tailor deploy` creates for it. A client without that
 * vault is left alone. After each write the client's current secret is read again, and written
 * instead when another rotation replaced it in between, so the vault ends up with the secret the
 * client accepts.
 * @param params - Client, workspace, IdP client, and its secret
 * @returns Whether the vault was updated, and the secret it holds
 */
export async function writeClientSecretToVault(
  params: WriteClientSecretToVaultParams,
): Promise<VaultWriteOutcome> {
  const { client, workspaceId, target } = params;
  const names = vaultNames(target);
  if (!names) return { vault: "no-vault", clientSecret: params.clientSecret };
  const vault = await getOrNull(() =>
    client.getSecretManagerVault({
      workspaceId,
      secretmanagerVaultName: names.secretmanagerVaultName,
    }),
  );
  if (!vault) return { vault: "no-vault", clientSecret: params.clientSecret };

  let clientSecret = params.clientSecret;
  for (let attempt = 0; attempt < MAX_VAULT_WRITES; attempt++) {
    const request = { workspaceId, ...names, secretmanagerSecretValue: clientSecret };
    const updated = await getOrNull(() => client.updateSecretManagerSecret(request));
    if (!updated) await client.createSecretManagerSecret(request);

    let currentSecret: string;
    try {
      const { client: current } = await client.getIdPClient({
        workspaceId,
        namespaceName: target.namespaceName,
        name: target.name,
      });
      currentSecret = current?.clientSecret ?? "";
    } catch (error) {
      throw CLIError({
        code: "IDP_CLIENT_VAULT_SYNC_UNVERIFIED",
        message: `The secret was written to the vault of IdP client "${target.namespaceName}/${target.name}", but the client's current secret could not be read to confirm it is still the one the client accepts.`,
        details:
          "Logins keep working unless another rotation replaced the client's secret after it was read.",
        suggestion: "Run resync-secret to write the client's current secret to the vault again.",
        context: idpClientContext(target),
        cause: error,
      });
    }
    if (currentSecret === clientSecret) return { vault: "updated", clientSecret };
    logger.registerSecret(currentSecret);
    clientSecret = currentSecret;
  }
  throw CLIError({
    code: "IDP_CLIENT_SECRET_UNSETTLED",
    message: `The secret of IdP client "${target.namespaceName}/${target.name}" kept changing while it was written to the vault.`,
    details: "Another rotation of the same client is running.",
    context: idpClientContext(target),
  });
}
