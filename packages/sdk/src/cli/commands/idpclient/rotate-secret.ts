import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";
import {
  confirmationArgs,
  deployLockArgs,
  deployLockWaitTimeout,
  deploymentArgs,
  recoveryContextArgs,
  SKIP_CONFIRMATION_SUGGESTION,
} from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError, isCLIError } from "#/cli/errors/errors";
import { type CLIWarning, reportWarning, withCollectedWarnings } from "#/cli/errors/warnings";
import { withCallSignal } from "#/cli/platform/call-signal";
import { type OperatorClient } from "#/cli/platform/client";
import { withDeployLock } from "#/cli/platform/deploy-lock";
import { printDeployLockHolder, untilInterrupted } from "#/cli/platform/deploy-lock-command";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { isRotationRefused } from "#/cli/platform/rotation";
import { logger } from "#/cli/ui/logger";
import { prompt } from "#/cli/ui/prompt";
import { assertDefined } from "#/utils/assert";
import { idpClientArgs } from "./args";
import { resolveIdPClientTarget, type IdPClientRef } from "./resolve";
import {
  assertVaultNotShared,
  resolveVaultSync,
  writeClientSecretToVault,
  type VaultWriteOutcome,
  type VaultWriteResult,
} from "./vault";

export interface RotatedIdPClientSecret {
  idpNamespace: string;
  name: string;
  clientId: string;
  /** The client's secret: the one this rotation issued, or a newer one another rotation issued. */
  clientSecret: string;
  /** Whether the vault `tailor deploy` creates for the client now holds the secret. */
  vault: VaultWriteResult;
  /** Another rotation replaced the secret while this one ran, so `clientSecret` is the newer one. */
  replacedByConcurrentRotation?: true;
  /** What the rotation warned about, in the order it warned; left out when there is nothing */
  warnings?: CLIWarning[];
}

export interface RotateIdPClientSecretOptions {
  /** IdP client name, or `<idp>/<name>`, which needs no config file. */
  name: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  configPath?: string | undefined;
  /**
   * Vault to write the new secret to when no Auth service's built-in IdP reads it for the client.
   * Must be the vault `tailor deploy` creates for the client.
   */
  vaultName?: string | undefined;
  /**
   * Stops the call before it rotates the secret, rejecting with the signal's reason; once the
   * rotation is sent, the call finishes.
   */
  signal?: AbortSignal | undefined;
  /**
   * How long to wait, in milliseconds, while another run holds the workspace's deploy lock (default
   * 0). The call then fails with `DEPLOY_LOCK_HELD`.
   */
  lockWaitTimeout?: number | undefined;
}

interface RotationTarget {
  client: OperatorClient;
  workspaceId: string;
  target: IdPClientRef;
  profile: string | undefined;
  syncVault: boolean;
}

interface IdPClientCommandParams {
  target: IdPClientRef;
  profile: string | undefined;
  workspaceId: string;
}

function idpClientCommand(
  subcommand: "rotate-secret" | "resync-secret",
  params: IdPClientCommandParams,
) {
  const { target, profile, workspaceId } = params;
  return {
    command: "tailor",
    args: [
      "idpclient",
      subcommand,
      `${target.namespaceName}/${target.name}`,
      ...recoveryContextArgs({ profile, workspaceId }),
    ],
  };
}

interface RotationHooks {
  /** Called with the workspace and the holder while the call waits for the deploy lock. */
  onWaiting?: typeof printDeployLockHolder | undefined;
  /** Build the command to run again with `--vault-name` when the vault cannot be written on its own */
  retry?: ((params: IdPClientCommandParams) => { command: string; args: string[] }) | undefined;
  /** Called once the client and its vault are resolved, before its secret is rotated. */
  confirm?: (() => Promise<void>) | undefined;
  /**
   * Print the client's secret before failing on the vault write, so the operator still has it.
   * Resolves to whether the secret printed is the client's current one.
   */
  printSecretOnVaultFailure?:
    | ((
        rotated: Omit<RotatedIdPClientSecret, "vault" | "warnings">,
        target: RotationTarget,
      ) => Promise<boolean>)
    | undefined;
}

async function prepareRotation(
  context: Pick<RotationTarget, "client" | "workspaceId">,
  options: RotateIdPClientSecretOptions,
  hooks: RotationHooks,
): Promise<RotationTarget> {
  const { client, workspaceId } = context;
  const target = await resolveIdPClientTarget(options.name, options.configPath);
  await assertVaultNotShared({ client, workspaceId, target });
  const { profile } = options;
  const syncVault = await resolveVaultSync({
    client,
    workspaceId,
    target,
    vaultName: options.vaultName,
    retry: hooks.retry?.({ target, profile, workspaceId }),
  });
  return { client, workspaceId, target, profile, syncVault };
}

async function currentClientSecret(params: RotationTarget): Promise<string | undefined> {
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

async function performRotation(
  params: RotationTarget,
  hooks: RotationHooks = {},
): Promise<RotatedIdPClientSecret> {
  const { client, workspaceId, target, profile } = params;
  const qualified = `${target.namespaceName}/${target.name}`;
  const resyncNext = idpClientCommand("resync-secret", { target, profile, workspaceId });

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
    if (isRotationRefused(error)) throw error;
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

  const base = { idpNamespace: target.namespaceName, name: target.name, clientId };
  let outcome: VaultWriteOutcome = { vault: "no-vault", clientSecret };
  try {
    if (params.syncVault) {
      outcome = await writeClientSecretToVault({ client, workspaceId, target, clientSecret });
    }
  } catch (error) {
    const unverified = isCLIError(error) && error.code === "IDP_CLIENT_VAULT_SYNC_UNVERIFIED";
    const loginsFail = unverified
      ? "The vault holds the secret this rotation issued, so logins keep working unless another rotation replaced the client's secret meanwhile."
      : "Logins through the builtin IdP that uses this client fail until the vault holds the new secret.";
    let details = loginsFail;
    if (hooks.printSecretOnVaultFailure) {
      const printedCurrent = await hooks.printSecretOnVaultFailure(
        { ...base, clientSecret },
        params,
      );
      details = printedCurrent
        ? `${loginsFail} The client's current secret is printed above.`
        : `${loginsFail} The secret printed above is the one this rotation issued; the client's current secret could not be read to confirm it is still valid.`;
    }
    throw CLIError({
      code: unverified ? "IDP_CLIENT_VAULT_SYNC_UNVERIFIED" : "IDP_CLIENT_VAULT_UPDATE_FAILED",
      message: unverified
        ? `Client secret of IdP client "${qualified}" was rotated and written to its vault, but the client's secret could not be read again to confirm the vault still matches it.`
        : `Client secret of IdP client "${qualified}" was rotated, but writing it to its vault failed.`,
      details,
      suggestion: "Run resync-secret to write the current secret to the vault without rotating.",
      next: resyncNext,
      context: { idpNamespace: target.namespaceName, idpClient: target.name },
      cause: error,
    });
  }

  const replaced = outcome.clientSecret !== clientSecret;
  const idpClient = { namespace: target.namespaceName, client: target.name };
  if (replaced) {
    reportWarning({
      type: "idpClientSecretReplaced",
      message: `Another rotation replaced the secret of IdP client "${qualified}" while this one ran. The returned secret is the client's current one.`,
      context: idpClient,
    });
  }
  if (outcome.vault === "no-vault") {
    reportWarning({
      type: "idpClientVaultNotWritten",
      message: `No vault was written for IdP client "${qualified}", so only the client was updated.`,
      suggestion: "Update every consumer of the client with the new secret.",
      context: idpClient,
    });
  }
  return {
    ...base,
    clientSecret: outcome.clientSecret,
    vault: outcome.vault,
    ...(replaced && { replacedByConcurrentRotation: true as const }),
  };
}

/**
 * Replace an IdP client's client secret, keeping its client ID. When an Auth service's builtin IdP
 * reads the client's secret from the vault `tailor deploy` creates for it, the new secret is written
 * there too, so logins keep working.
 * @param options - IdP client and workspace to rotate in
 * @returns The client with its new secret
 */
export async function rotateIdPClientSecret(
  options: RotateIdPClientSecretOptions,
): Promise<RotatedIdPClientSecret> {
  return await rotateIdPClientSecretWith(defaultCliDeps, options);
}

/**
 * {@link rotateIdPClientSecret} with the given Platform access.
 * @param deps - Platform access
 * @param options - IdP client and workspace to rotate in
 * @returns The client with its new secret
 */
export async function rotateIdPClientSecretWith(
  deps: CliDeps,
  options: RotateIdPClientSecretOptions,
): Promise<RotatedIdPClientSecret> {
  return await runRotation(deps, options);
}

async function runRotation(
  deps: CliDeps,
  options: RotateIdPClientSecretOptions,
  hooks: RotationHooks = {},
): Promise<RotatedIdPClientSecret> {
  return withCollectedWarnings(() =>
    withCallSignal(options.signal, async (call) => {
      const { profile } = options;
      const context = await loadOperatorWorkspaceContext(deps, {
        profile,
        workspaceId: options.workspaceId,
        call,
      });
      const { workspaceId } = context;
      return await withDeployLock(
        {
          deps,
          profile,
          workspaceId,
          operation: "idpclient rotate-secret",
          lockWaitTimeoutMs: options.lockWaitTimeout,
          signal: call.signal,
          onWaiting: (holder) => hooks.onWaiting?.(workspaceId, holder),
        },
        async () => {
          const prepared = await prepareRotation(context, options, hooks);
          await hooks.confirm?.();
          return await performRotation(prepared, hooks);
        },
      );
    }),
  );
}

export const rotateSecretCommand = defineAppCommand({
  name: "rotate-secret",
  description: "Replace an IdP client's client secret, keeping its client ID.",
  notes:
    "The old secret stops working at once. Tokens already issued to the client are not revoked. When an Auth service's builtin IdP reads the client's secret from the vault `tailor deploy` creates for it, the new secret is also written there, so logins keep working. If that vault exists but nothing reads it for the client, the command stops before rotating unless `--vault-name` names it. If the write fails, the new secret is still printed and the command exits with an error; run `resync-secret` to write the vault again without rotating. The new secret is printed only once.",
  args: z.strictObject({
    ...deploymentArgs,
    ...confirmationArgs,
    ...idpClientArgs,
    ...deployLockArgs,
  }),
  gracefulShutdown: true,
  run: (args) =>
    untilInterrupted(args, async () => {
      await assertWritable({ profile: args.profile });
      const result = await runRotation(
        cliDeps(args),
        {
          name: args.name,
          workspaceId: args["workspace-id"],
          profile: args.profile,
          configPath: args.config,
          vaultName: args["vault-name"],
          lockWaitTimeout: deployLockWaitTimeout(args),
        },
        {
          onWaiting: printDeployLockHolder,
          retry: (params) => idpClientCommand("rotate-secret", params),
          confirm: args.yes
            ? undefined
            : async () => {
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
              },
          printSecretOnVaultFailure: async (rotated, prepared) => {
            const current = await currentClientSecret(prepared);
            if (current !== undefined && current !== rotated.clientSecret) {
              logger.warn(
                `Another rotation replaced the secret of IdP client "${rotated.idpNamespace}/${rotated.name}" while this one ran. The secret printed is the client's current one.`,
              );
            }
            logger.out({ ...rotated, clientSecret: current ?? rotated.clientSecret });
            return current !== undefined;
          },
        },
      );
      logger.success(
        `Client secret of IdP client "${result.idpNamespace}/${result.name}" rotated.`,
      );
      logger.out(result, { display: { warnings: null } });
    }),
});
