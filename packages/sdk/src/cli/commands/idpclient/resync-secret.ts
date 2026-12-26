import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";
import {
  deployLockArgs,
  deployLockWaitTimeout,
  deploymentArgs,
  recoveryContextArgs,
} from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { type CLIWarning, withCollectedWarnings } from "#/cli/errors/warnings";
import { withCallSignal } from "#/cli/platform/call-signal";
import { withDeployLock } from "#/cli/platform/deploy-lock";
import { printDeployLockHolder, untilInterrupted } from "#/cli/platform/deploy-lock-command";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { assertDefined } from "#/utils/assert";
import { idpClientArgs } from "./args";
import { resolveIdPClientTarget } from "./resolve";
import { assertVaultNotShared, resolveVaultSync, writeClientSecretToVault } from "./vault";

export interface ResyncIdPClientSecretOptions {
  /** IdP client name, or `<idp>/<name>`, which needs no config file. */
  name: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  configPath?: string | undefined;
  /**
   * Vault to write the secret to when no Auth service's built-in IdP reads it for the client. Must
   * be the vault `tailor deploy` creates for the client.
   */
  vaultName?: string | undefined;
  /**
   * Stops the call before it writes the secret to the vault, rejecting with the signal's reason;
   * once that request is sent, the call finishes.
   */
  signal?: AbortSignal | undefined;
  /**
   * How long to wait, in milliseconds, while another run holds the workspace's deploy lock (default
   * 0). The call then fails with `DEPLOY_LOCK_HELD`.
   */
  lockWaitTimeout?: number | undefined;
}

export interface ResyncedIdPClientSecret {
  workspaceId: string;
  idpNamespace: string;
  name: string;
  /** What the resync warned about, in the order it warned; left out when there is nothing */
  warnings?: CLIWarning[];
}

interface ResyncRetryParams {
  workspaceId: string;
  /** The IdP client as `<idp>/<name>` */
  qualified: string;
}

interface ResyncHooks {
  /** Called with the workspace and the holder while the call waits for the deploy lock. */
  onWaiting?: typeof printDeployLockHolder | undefined;
  /** Build the command to run again with `--vault-name` when the vault cannot be written on its own */
  retry?: ((params: ResyncRetryParams) => { command: string; args: string[] }) | undefined;
}

/**
 * Write an IdP client's current secret to the vault `tailor deploy` creates for it, without rotating.
 * @param options - IdP client and workspace to resync in
 * @returns The IdP client whose vault was written
 */
export async function resyncIdPClientSecret(
  options: ResyncIdPClientSecretOptions,
): Promise<ResyncedIdPClientSecret> {
  return await resyncIdPClientSecretWith(defaultCliDeps, options);
}

/**
 * {@link resyncIdPClientSecret} with the given Platform access.
 * @param deps - Platform access
 * @param options - IdP client and workspace to resync in
 * @returns The IdP client whose vault was written
 */
export async function resyncIdPClientSecretWith(
  deps: CliDeps,
  options: ResyncIdPClientSecretOptions,
): Promise<ResyncedIdPClientSecret> {
  return await resync(deps, options);
}

async function resync(
  deps: CliDeps,
  options: ResyncIdPClientSecretOptions,
  hooks: ResyncHooks = {},
): Promise<ResyncedIdPClientSecret> {
  return withCollectedWarnings(() =>
    withCallSignal(options.signal, async (call) => {
      const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
        profile: options.profile,
        workspaceId: options.workspaceId,
        call,
      });
      return await withDeployLock(
        {
          deps,
          profile: options.profile,
          workspaceId,
          operation: "idpclient resync-secret",
          lockWaitTimeoutMs: options.lockWaitTimeout,
          signal: call.signal,
          onWaiting: (holder) => hooks.onWaiting?.(workspaceId, holder),
        },
        async () => {
          const target = await resolveIdPClientTarget(options.name, options.configPath);
          const qualified = `${target.namespaceName}/${target.name}`;

          await assertVaultNotShared({ client, workspaceId, target });
          const syncVault = await resolveVaultSync({
            client,
            workspaceId,
            target,
            vaultName: options.vaultName,
            retry: hooks.retry?.({ workspaceId, qualified }),
          });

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

          const { vault } = syncVault
            ? await writeClientSecretToVault({ client, workspaceId, target, clientSecret })
            : { vault: "no-vault" };
          if (vault === "no-vault") {
            throw CLIError({
              code: "IDP_CLIENT_VAULT_NOT_FOUND",
              message: `IdP client "${qualified}" has no vault created by tailor deploy.`,
              details: "Only IdP clients deployed by tailor deploy have a vault to resync.",
              context: { idpNamespace: target.namespaceName, idpClient: target.name },
            });
          }
          return { workspaceId, idpNamespace: target.namespaceName, name: target.name };
        },
      );
    }),
  );
}

export const resyncSecretCommand = defineAppCommand({
  name: "resync-secret",
  description:
    "Write an IdP client's current secret to the vault tailor deploy creates for it, without rotating.",
  notes:
    "Use it when `rotate-secret` rotated the secret but could not write it to the vault. Each run writes the IdP client's current secret to the vault. A vault that no Auth service's builtin IdP reads for the client is written only when `--vault-name` names it.",
  args: z.strictObject({
    ...deploymentArgs,
    ...idpClientArgs,
    ...deployLockArgs,
  }),
  gracefulShutdown: true,
  run: (args) =>
    untilInterrupted(args, async () => {
      await assertWritable({ profile: args.profile });
      const resynced = await resync(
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
          retry: (target) => ({
            command: "tailor",
            args: [
              "idpclient",
              "resync-secret",
              target.qualified,
              ...recoveryContextArgs({ profile: args.profile, workspaceId: target.workspaceId }),
            ],
          }),
        },
      );

      logger.success(
        `Vault of IdP client "${resynced.idpNamespace}/${resynced.name}" holds its current secret.`,
      );
      printMutationResult({ changed: true, ...resynced });
    }),
});
