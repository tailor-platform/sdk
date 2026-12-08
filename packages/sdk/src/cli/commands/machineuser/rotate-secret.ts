import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { confirmationArgs, deploymentArgs, SKIP_CONFIRMATION_SUGGESTION } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { loadConfigForBareName } from "#/cli/config/bare-name-config";
import { machineUserAuths } from "#/cli/config/config-file";
import { CLIError } from "#/cli/errors/errors";
import { parseMachineUserRef, resolveMachineUser } from "#/cli/platform/machine-user";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { prompt } from "#/cli/ui/prompt";
import { assertDefined } from "#/utils/assert";

interface RotatedMachineUserSecret {
  authNamespace: string;
  name: string;
  clientId: string;
  clientSecret: string;
}

interface RotateMachineUserSecretOptions {
  name: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  configPath?: string | undefined;
}

async function resolveTarget(
  value: string,
  configPath: string | undefined,
): Promise<{ authNamespace: string; name: string }> {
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

/**
 * Replace a machine user's client secret, keeping its client ID.
 * @param options - Machine user and workspace to rotate in
 * @returns The machine user with its new client secret
 */
async function rotateMachineUserSecret(
  options: RotateMachineUserSecretOptions,
): Promise<RotatedMachineUserSecret> {
  const { client, workspaceId } = await loadOperatorWorkspaceContext({
    profile: options.profile,
    workspaceId: options.workspaceId,
  });
  const { authNamespace, name } = await resolveTarget(options.name, options.configPath);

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
    throw error;
  }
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
    if (!args.yes) {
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
    }

    const rotated = await rotateMachineUserSecret({
      name: args.name,
      workspaceId: args["workspace-id"],
      profile: args.profile,
      configPath: args.config,
    });

    logger.success(
      `Client secret of machine user "${rotated.authNamespace}/${rotated.name}" rotated.`,
    );
    logger.out(rotated);
  },
});
