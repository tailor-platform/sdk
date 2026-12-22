import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { confirmationArgs, deploymentArgs, SKIP_CONFIRMATION_SUGGESTION } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { loadConfigForBareName } from "#/cli/config/bare-name-config";
import { machineUserAuths } from "#/cli/config/config-file";
import { CLIError } from "#/cli/errors/errors";
import { type CLIWarning, withCollectedWarnings } from "#/cli/errors/warnings";
import { withCallSignal } from "#/cli/platform/call-signal";
import { type OperatorClient } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { parseMachineUserRef, resolveMachineUser } from "#/cli/platform/machine-user";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { isRotationRefused } from "#/cli/platform/rotation";
import { logger } from "#/cli/ui/logger";
import { prompt } from "#/cli/ui/prompt";
import { assertDefined } from "#/utils/assert";

export interface RotatedMachineUserSecret {
  authNamespace: string;
  name: string;
  clientId: string;
  clientSecret: string;
  /** What the rotation warned about, in the order it warned; left out when there is nothing */
  warnings?: CLIWarning[];
}

interface MachineUserTarget {
  authNamespace: string;
  name: string;
}

async function resolveTarget(
  value: string,
  configPath: string | undefined,
): Promise<MachineUserTarget> {
  const ref = parseMachineUserRef(value);
  if (ref.authNamespace !== undefined) return { authNamespace: ref.authNamespace, name: ref.name };
  const loaded = await loadConfigForBareName({
    configPath,
    value,
    qualifiedForm: "<auth>/<name>",
  });
  const invoker = resolveMachineUser({ value, auths: machineUserAuths(loaded) });
  return { authNamespace: invoker.namespace, name: invoker.machineUserName };
}

export interface RotateMachineUserSecretOptions {
  /** Machine user name, or `<auth>/<name>`, which needs no config file. */
  name: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  configPath?: string | undefined;
  /**
   * Stops the call before it rotates the secret, rejecting with the signal's reason; once the
   * rotation is sent, the call finishes.
   */
  signal?: AbortSignal | undefined;
}

interface RotateMachineUserSecretParams {
  client: OperatorClient;
  workspaceId: string;
  target: MachineUserTarget;
}

async function rotateResolvedMachineUserSecret(
  params: RotateMachineUserSecretParams,
): Promise<RotatedMachineUserSecret> {
  const { client, workspaceId, target } = params;
  const { authNamespace, name } = target;
  try {
    const { machineUser } = await client.rotateAuthMachineUserClientSecret({
      workspaceId,
      authNamespace,
      name,
    });
    const rotated = assertDefined(machineUser, "machineUser missing in response");
    logger.registerSecret(rotated.clientSecret);
    return {
      authNamespace,
      name,
      clientId: rotated.clientId,
      clientSecret: rotated.clientSecret,
    };
  } catch (error) {
    if (error instanceof ConnectError && error.code === Code.NotFound) {
      throw CLIError({
        code: "MACHINE_USER_NOT_FOUND",
        message: `Machine user "${authNamespace}/${name}" not found.`,
        context: { authNamespace, machineUser: name },
        cause: error,
      });
    }
    if (isRotationRefused(error)) throw error;
    throw CLIError({
      code: "MACHINE_USER_SECRET_ROTATION_UNCERTAIN",
      message: `Rotating the client secret of machine user "${authNamespace}/${name}" failed, and the secret may have been replaced anyway.`,
      details:
        "If the rotation took effect, the old secret no longer works and access tokens already issued to the machine user are revoked.",
      suggestion:
        "If the old secret stops working, run rotate-secret again to get a secret you can use.",
      context: { authNamespace, machineUser: name },
      cause: error,
    });
  }
}

/**
 * Replace a machine user's client secret, keeping its client ID. Access tokens already issued to the
 * machine user are revoked.
 * @param options - Machine user and workspace to rotate in
 * @returns The machine user with its new client secret
 */
export async function rotateMachineUserSecret(
  options: RotateMachineUserSecretOptions,
): Promise<RotatedMachineUserSecret> {
  return await rotateMachineUserSecretWith(defaultCliDeps, options);
}

/**
 * {@link rotateMachineUserSecret} with the given Platform access.
 * @param deps - Platform access
 * @param options - Machine user and workspace to rotate in
 * @returns The machine user with its new client secret
 */
export async function rotateMachineUserSecretWith(
  deps: CliDeps,
  options: RotateMachineUserSecretOptions,
): Promise<RotatedMachineUserSecret> {
  return await runRotation(deps, options);
}

/** What only the `tailor machineuser rotate-secret` command adds to a rotation: its confirmation. */
interface RotationAdapter {
  /** Called once the machine user is resolved, before its secret is rotated. */
  confirm?: (() => Promise<void>) | undefined;
}

async function runRotation(
  deps: CliDeps,
  options: RotateMachineUserSecretOptions,
  adapter: RotationAdapter = {},
): Promise<RotatedMachineUserSecret> {
  return withCollectedWarnings(() =>
    withCallSignal(options.signal, async (call) => {
      const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
        profile: options.profile,
        workspaceId: options.workspaceId,
        call,
      });
      const target = await resolveTarget(options.name, options.configPath);
      await adapter.confirm?.();
      return await rotateResolvedMachineUserSecret({ client, workspaceId, target });
    }),
  );
}

export const rotateSecretCommand = defineAppCommand({
  name: "rotate-secret",
  description: "Replace a machine user's client secret, keeping its client ID.",
  notes:
    "The old secret stops working at once, and access tokens already issued to the machine user are revoked, although requests made with them may still succeed for a few minutes. The new secret is printed only once.",
  args: z.strictObject({
    ...deploymentArgs,
    ...confirmationArgs,
    name: arg(z.string(), {
      positional: true,
      description:
        "Machine user name, or `<auth>/<name>` to name its Auth service too. Without a config file, `<auth>/<name>` is required.",
    }),
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const rotated = await runRotation(
      cliDeps(args),
      {
        name: args.name,
        workspaceId: args["workspace-id"],
        profile: args.profile,
        configPath: args.config,
      },
      {
        confirm: args.yes
          ? undefined
          : async () => {
              const confirmation = await prompt.text({
                message: `Enter the machine user name to confirm the secret rotation ("${args.name}"):`,
                suggestion: SKIP_CONFIRMATION_SUGGESTION,
              });
              if (confirmation !== args.name) {
                throw CLIError({
                  code: "MACHINE_USER_SECRET_ROTATION_CANCELLED",
                  message: "Secret rotation cancelled: the entered name did not match.",
                  suggestion:
                    "Run the command again and enter the name exactly as shown, or pass --yes to skip the confirmation.",
                });
              }
            },
      },
    );

    logger.success(
      `Client secret of machine user "${rotated.authNamespace}/${rotated.name}" rotated.`,
    );
    logger.out(rotated, { display: { warnings: null } });
  },
});
