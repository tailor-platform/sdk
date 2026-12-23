import { Code, ConnectError, createContextValues } from "@connectrpc/connect";
import { CLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import {
  alreadyExistsExpected,
  fetchAllTolerant,
  type OperatorClient,
} from "#/cli/platform/client";
import { logger } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import { createChangeSet } from "./change-set";
import { idpClientVaultName } from "./idp";
import {
  buildMetaRequest,
  hasMatchingSdkVersion,
  labelRefreshOf,
  type MetadataLabelWrite,
  resourceTrn,
  writeLabelRefreshes,
  writeMetadataLabels,
} from "./label";
import { createOwnershipTracker, fetchExistingResourcesWithLabels } from "./owned-resource";
import {
  hashValue,
  loadSecretsState,
  saveSecretsState,
  secretsStateScope,
  serializeUpdateTime,
  withSecretsStateLock,
} from "./secrets-state";
import { deploySignal } from "./signal";
import type { ApplyPhase, PlanContext } from "#/cli/deploy/types";
import type { ConfigServices } from "#/cli/services/application";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type {
  CreateSecretManagerSecretRequestSchema,
  CreateSecretManagerVaultRequestSchema,
  UpdateSecretManagerSecretRequestSchema,
} from "@tailor-platform/tailor-proto/secret_manager_pb";

type CreateVault = {
  name: string;
  workspaceId: string;
  metaRequest: MetadataLabelWrite;
};

type ExistingVault = {
  name: string;
  workspaceId: string;
  metaRequest: MetadataLabelWrite;
};

type DeleteVault = {
  name: string;
  workspaceId: string;
};

type CreateSecret = {
  name: string;
  secretName: string;
  workspaceId: string;
  vaultName: string;
  value: string;
  createOnly: boolean;
};

type UpdateSecret = {
  name: string;
  secretName: string;
  workspaceId: string;
  vaultName: string;
  value: string;
};

type DeleteSecret = {
  name: string;
  secretName: string;
  workspaceId: string;
  vaultName: string;
};

/**
 * Build the CreateSecretManagerVault request for a planned vault create.
 * @param create - Planned vault create
 * @returns Request init shape
 */
export function vaultCreateRequest(
  create: CreateVault,
): MessageInitShape<typeof CreateSecretManagerVaultRequestSchema> {
  return {
    workspaceId: create.workspaceId,
    secretmanagerVaultName: create.name,
  };
}

/**
 * Build the CreateSecretManagerSecret request for a planned secret create.
 * @param create - Planned secret create
 * @returns Request init shape
 */
export function secretCreateRequest(
  create: CreateSecret,
): MessageInitShape<typeof CreateSecretManagerSecretRequestSchema> {
  return {
    workspaceId: create.workspaceId,
    secretmanagerVaultName: create.vaultName,
    secretmanagerSecretName: create.secretName,
    secretmanagerSecretValue: create.value,
  };
}

/**
 * Create a planned secret. A create-only secret that already exists keeps its value.
 * @param client - Operator client instance
 * @param create - Planned secret create
 * @returns The create response, or undefined when a create-only secret already existed
 */
async function createSecret(client: OperatorClient, create: CreateSecret) {
  if (!create.createOnly) {
    return await client.createSecretManagerSecret(secretCreateRequest(create));
  }
  try {
    return await client.createSecretManagerSecret(secretCreateRequest(create), {
      contextValues: createContextValues().set(alreadyExistsExpected, true),
    });
  } catch (error) {
    if (error instanceof ConnectError && error.code === Code.AlreadyExists) {
      return undefined;
    }
    throw error;
  }
}

/**
 * Build the UpdateSecretManagerSecret request for a planned secret update.
 * @param update - Planned secret update
 * @returns Request init shape
 */
export function secretUpdateRequest(
  update: UpdateSecret,
): MessageInitShape<typeof UpdateSecretManagerSecretRequestSchema> {
  return {
    workspaceId: update.workspaceId,
    secretmanagerVaultName: update.vaultName,
    secretmanagerSecretName: update.secretName,
    secretmanagerSecretValue: update.value,
  };
}

function collectIdPClientVaultNames(idpServices: ConfigServices["idpServices"]) {
  return new Set(
    idpServices.flatMap((idp) => idp.clients.map((name) => idpClientVaultName(idp.name, name))),
  );
}

const RESERVED_VAULT_NAME_PREFIX = "tailor--";

function validateDeclaredVaultNames(
  secretVaults: ReadonlyArray<{ vaultName: string }>,
  idpClientVaultNames: ReadonlySet<string>,
) {
  for (const { vaultName } of secretVaults) {
    if (idpClientVaultNames.has(vaultName)) {
      throw CLIError({
        code: "RESERVED_VAULT_NAME",
        message: `Vault "${vaultName}" has the name of the vault the SDK creates for an IdP client.`,
        suggestion:
          "Rename the vault in defineSecretManager(). If this application already manages a vault with that name, renaming it and removing the declaration both delete the old vault and its secrets on the next deploy, including the secret of an IdP client that already exists.",
      });
    }
    if (vaultName.startsWith(RESERVED_VAULT_NAME_PREFIX)) {
      reportWarning({
        type: "reservedVaultNamePrefix",
        message: `Vault "${vaultName}" starts with "${RESERVED_VAULT_NAME_PREFIX}", a prefix reserved for vaults the platform manages. In v3 this will be an error; rename the vault in defineSecretManager().`,
        context: { vault: vaultName, prefix: RESERVED_VAULT_NAME_PREFIX },
      });
    }
  }
}

/**
 * Plan secret manager changes based on current and desired state.
 * @param context - Planning context
 * @returns Planned changes for vaults and secrets
 */
export async function planSecretManager(context: PlanContext) {
  const { client, workspaceId, application, owner, forRemoval, forceApplyAll = false } = context;
  const secretVaults = forRemoval ? [] : application.secrets;
  const idpClientVaultNames = collectIdPClientVaultNames(application.idpServices);
  validateDeclaredVaultNames(secretVaults, idpClientVaultNames);

  const vaultChangeSet = createChangeSet<CreateVault, ExistingVault, DeleteVault>(
    "Secret Manager vaults",
  );
  const secretChangeSet = createChangeSet<CreateSecret, UpdateSecret, DeleteSecret>(
    "Secret Manager secrets",
  );
  const ownership = createOwnershipTracker(owner);

  // Fetch all existing vaults with metadata to track managed resources
  const existingVaults = await fetchExistingResourcesWithLabels({
    client,
    fetchPage: async (pageToken, maxPageSize) => {
      const { vaults, nextPageToken } = await client.listSecretManagerVaults({
        workspaceId,
        pageToken,
        pageSize: maxPageSize,
      });
      return [vaults, nextPageToken];
    },
    getName: (resource) => resource.name,
    getTrn: (name) => resourceTrn(workspaceId, "vault", name),
  });

  const stateScope = secretsStateScope(context);
  const state = loadSecretsState(stateScope);
  const skippedSecrets: string[] = [];

  await Promise.all(
    secretVaults.map(async (vault) => {
      const vaultName = vault.vaultName;
      const existing = existingVaults[vaultName];
      const metaRequest = await buildMetaRequest({
        trn: resourceTrn(workspaceId, "vault", vaultName),
        owner,
      });

      if (existing) {
        const owned = ownership.ownsDesired(existing.allLabels, {
          resourceType: "secret.vault",
          resourceName: vaultName,
        });
        if (owned && hasMatchingSdkVersion(existing.allLabels, metaRequest.labels)) {
          vaultChangeSet.unchanged.push({
            name: vaultName,
            ...labelRefreshOf(existing.allLabels, metaRequest),
          });
        } else {
          vaultChangeSet.updates.push({
            name: vaultName,
            workspaceId,
            metaRequest,
            ...(owned && { forcedBySdkVersion: true }),
          });
        }
        delete existingVaults[vaultName];
      } else {
        vaultChangeSet.creates.push({
          name: vaultName,
          workspaceId,
          metaRequest,
        });
      }

      // Fetch existing secrets in this vault
      const existingSecretTimes = new Map<string, string | undefined>();
      if (existing) {
        const secrets = await fetchAllTolerant(async (pageToken, maxPageSize) => {
          const { secrets, nextPageToken } = await client.listSecretManagerSecrets({
            workspaceId,
            secretmanagerVaultName: vaultName,
            pageToken,
            pageSize: maxPageSize,
          });
          return [secrets, nextPageToken];
        });
        for (const secret of secrets) {
          existingSecretTimes.set(secret.name, serializeUpdateTime(secret.updateTime));
        }
      }

      const existingSet = new Set(existingSecretTimes.keys());

      // Diff secrets
      for (const secret of vault.secrets) {
        if (secret.value == null) {
          // Nullish value: skip create/update/delete for this secret
          existingSet.delete(secret.name);
          skippedSecrets.push(`${vaultName}/${secret.name}`);
          continue;
        }
        logger.registerSecret(secret.value);

        if (existingSet.has(secret.name)) {
          existingSet.delete(secret.name);
          if (secret.createOnly) continue;
          const stored = state.vaults[vaultName]?.[secret.name];
          const remoteUpdateTime = existingSecretTimes.get(secret.name);
          // Skip only when the stored hash matches and the remote updateTime
          // proves no other writer changed the secret since that hash was saved.
          const unchanged =
            stored !== undefined &&
            stored.hash === hashValue(secret.value) &&
            stored.updateTime !== undefined &&
            stored.updateTime === remoteUpdateTime;
          if (forceApplyAll || !unchanged) {
            secretChangeSet.updates.push({
              name: `${vaultName}/${secret.name}`,
              secretName: secret.name,
              workspaceId,
              vaultName,
              value: secret.value,
              ...(unchanged && { forcedBySdkVersion: true }),
            });
          }
        } else {
          secretChangeSet.creates.push({
            name: `${vaultName}/${secret.name}`,
            secretName: secret.name,
            workspaceId,
            vaultName,
            value: secret.value,
            createOnly: secret.createOnly,
          });
        }
      }

      // Remaining in existingSet are orphans - mark for deletion
      for (const orphanName of existingSet) {
        secretChangeSet.deletes.push({
          name: `${vaultName}/${orphanName}`,
          secretName: orphanName,
          workspaceId,
          vaultName,
        });
      }
    }),
  );

  // Remaining existing vaults not in config - mark managed ones for deletion
  for (const [name, entry] of Object.entries(existingVaults)) {
    if (!entry) continue;
    if (
      ownership.ownsRemaining(entry.allLabels, { resourceType: "secret.vault", resourceName: name })
    ) {
      // Delete secrets inside the vault before deleting the vault itself
      const secrets = await fetchAllTolerant(async (pageToken, maxPageSize) => {
        const { secrets, nextPageToken } = await client.listSecretManagerSecrets({
          workspaceId,
          secretmanagerVaultName: name,
          pageToken,
          pageSize: maxPageSize,
        });
        return [secrets, nextPageToken];
      });
      for (const secret of secrets) {
        secretChangeSet.deletes.push({
          name: `${name}/${secret.name}`,
          secretName: secret.name,
          workspaceId,
          vaultName: name,
        });
      }

      vaultChangeSet.deletes.push({
        name,
        workspaceId,
      });
    }
  }

  return {
    vaultChangeSet,
    secretChangeSet,
    skippedSecrets,
    ...ownership.result,
    stateScope,
  };
}

/**
 * Apply secret manager changes for the given phase.
 * @param client - Operator client instance
 * @param result - Planned secret changes
 * @param phase - Apply phase
 * @param application - Services whose secret hashes are persisted
 * @returns Promise that resolves when secret changes are applied
 */
export async function applySecretManager(
  client: OperatorClient,
  result: Awaited<ReturnType<typeof planSecretManager>>,
  phase: Extract<ApplyPhase, "create-update" | "delete"> = "create-update",
  application?: Readonly<ConfigServices>,
) {
  const { vaultChangeSet, secretChangeSet, stateScope } = result;

  if (phase === "create-update") {
    // Create vaults first and set metadata
    await Promise.all(
      vaultChangeSet.creates.map(async (create) => {
        await client.createSecretManagerVault(vaultCreateRequest(create));
        await writeMetadataLabels(client, create.metaRequest);
      }),
    );

    // Update metadata for existing vaults
    await Promise.all([
      ...vaultChangeSet.updates.map((update) => writeMetadataLabels(client, update.metaRequest)),
      ...writeLabelRefreshes(client, vaultChangeSet.unchanged),
    ]);

    const secretHashUpdates = [...secretChangeSet.creates, ...secretChangeSet.updates];
    if (secretHashUpdates.length > 0) {
      await withSecretsStateLock(
        stateScope,
        async () => {
          // Evidence must come from this deploy's own mutation responses; pairing
          // the hash with a re-listed timestamp could adopt another writer's.
          const appliedUpdateTimes = new Map<string, string | undefined>();
          const keptSecrets = new Set<string>();

          // Create new secrets
          await Promise.all(
            secretChangeSet.creates.map(async (create) => {
              const response = await createSecret(client, create);
              if (response === undefined) {
                keptSecrets.add(create.name);
                return;
              }
              appliedUpdateTimes.set(create.name, serializeUpdateTime(response.secret?.updateTime));
            }),
          );

          // Update existing secrets
          await Promise.all(
            secretChangeSet.updates.map(async (update) => {
              const response = await client.updateSecretManagerSecret(secretUpdateRequest(update));
              appliedUpdateTimes.set(update.name, serializeUpdateTime(response.secret?.updateTime));
            }),
          );

          if (application) {
            const state = loadSecretsState(stateScope);
            for (const secret of secretHashUpdates) {
              if (keptSecrets.has(secret.name)) continue;
              if (!Object.hasOwn(state.vaults, secret.vaultName)) {
                state.vaults[secret.vaultName] = {};
              }
              const updateTime = appliedUpdateTimes.get(secret.name);
              assertDefined(state.vaults[secret.vaultName], "vault state entry missing")[
                secret.secretName
              ] = {
                hash: hashValue(secret.value),
                ...(updateTime === undefined ? {} : { updateTime }),
              };
            }
            saveSecretsState(stateScope, state);
          }
        },
        deploySignal(),
      );
    }
  } else if (secretChangeSet.deletes.length > 0 || vaultChangeSet.deletes.length > 0) {
    await withSecretsStateLock(
      stateScope,
      async () => {
        // Delete orphan secrets
        await Promise.all(
          secretChangeSet.deletes.map((del) =>
            client.deleteSecretManagerSecret({
              workspaceId: del.workspaceId,
              secretmanagerVaultName: del.vaultName,
              secretmanagerSecretName: del.secretName,
            }),
          ),
        );

        // Delete orphan vaults
        await Promise.all(
          vaultChangeSet.deletes.map((del) =>
            client.deleteSecretManagerVault({
              workspaceId: del.workspaceId,
              secretmanagerVaultName: del.name,
            }),
          ),
        );

        // Remove deleted secrets and vaults from hash state
        const state = loadSecretsState(stateScope);
        for (const del of secretChangeSet.deletes) {
          if (Object.hasOwn(state.vaults, del.vaultName)) {
            delete assertDefined(state.vaults[del.vaultName], "vault state entry missing")[
              del.secretName
            ];
            if (
              Object.keys(assertDefined(state.vaults[del.vaultName], "vault state entry missing"))
                .length === 0
            ) {
              delete state.vaults[del.vaultName];
            }
          }
        }
        for (const del of vaultChangeSet.deletes) {
          delete state.vaults[del.name];
        }
        saveSecretsState(stateScope, state);
      },
      deploySignal(),
    );
  }
}
