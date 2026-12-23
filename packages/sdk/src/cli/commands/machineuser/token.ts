import { arg } from "@politty/zod";
import { z } from "zod";
import {
  deploymentArgs,
  resolveMachineUserInputSource,
  type MachineUserInputSource,
} from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { loadAuthApplication } from "#/cli/config/auth-applications";
import { configApplications } from "#/cli/config/config-applications";
import { machineUserAuths } from "#/cli/config/config-file";
import { loadConfigFile, type LoadedConfigFile } from "#/cli/config/config-loader";
import { CLIError } from "#/cli/errors/errors";
import { withCallSignal } from "#/cli/platform/call-signal";
import { fetchMachineUserToken, getOrThrow, type OperatorClient } from "#/cli/platform/client";
import { loadMachineUserName } from "#/cli/platform/context";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { resolveMachineUser } from "#/cli/platform/machine-user";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import type { AuthInvokerObject } from "#/types/auth.generated";
import type { Application } from "@tailor-platform/tailor-proto/application_resource_pb";

export interface GetMachineUserTokenOptions {
  name?: string | undefined;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  configPath?: string | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

type GetMachineUserTokenInternalOptions = GetMachineUserTokenOptions & {
  nameSource?: MachineUserInputSource | undefined;
};

export interface MachineUserTokenInfo {
  accessToken: string;
  tokenType: string;
  expiresAt: string;
}

interface TokenTarget {
  /** Application whose URL issues the token. */
  application: Application;
  invoker: AuthInvokerObject;
}

interface ResolveTokenTargetParams {
  client: OperatorClient;
  workspaceId: string;
  loaded: LoadedConfigFile;
  machineUser: string;
}

async function resolveTokenTarget(params: ResolveTokenTargetParams): Promise<TokenTarget> {
  const { client, workspaceId, loaded, machineUser } = params;
  if (loaded.kind === "config") {
    const application = await loadAuthApplication({
      client,
      workspaceId,
      name: loaded.config.name,
    });
    const auth = machineUserAuths(loaded).find(({ name }) => name === application.authNamespace);
    const invoker = resolveMachineUser({
      value: machineUser,
      auths: [{ name: application.authNamespace, machineUsers: auth?.machineUsers }],
    });
    return { application, invoker };
  }

  const invoker = resolveMachineUser({ value: machineUser, auths: machineUserAuths(loaded) });
  const { applications } = configApplications(loaded);
  const issuer = applications.find(({ authNamespace }) => authNamespace === invoker.namespace);
  if (!issuer) {
    throw CLIError({
      code: "MACHINE_USER_TOKEN_APP_NOT_FOUND",
      message: `No application uses Auth service "${invoker.namespace}" of machine user "${invoker.machineUserName}".`,
      details:
        "A machine user's token is issued through an application that uses its Auth service.",
      suggestion: `Set auth: "${invoker.namespace}" on an application under apps in tailor.config.ts, and deploy it.`,
      context: {
        machineUser: invoker.machineUserName,
        authNamespace: invoker.namespace,
        applications: applications.map(({ name }) => name),
      },
    });
  }
  const application = await loadAuthApplication({ client, workspaceId, name: issuer.name });
  return { application, invoker };
}

async function getMachineUserTokenInternal(
  deps: CliDeps,
  options: GetMachineUserTokenInternalOptions,
): Promise<MachineUserTokenInfo> {
  // Load and validate options
  const name = await loadMachineUserName({
    machineUser: options.name,
    machineUserSource: options.nameSource,
    profile: options.profile,
  });
  if (!name) {
    throw CLIError({
      code: "MACHINE_USER_REQUIRED",
      message: "Machine user is required.",
      suggestion:
        "Provide `name` / the NAME argument, set TAILOR_PLATFORM_MACHINE_USER_NAME, or set a profile default with 'tailor profile update <profile> --machine-user <name>'.",
      command: "machineuser token",
    });
  }

  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options.profile,
      workspaceId: options.workspaceId,
      call,
    });
    return await requestMachineUserToken({
      client,
      workspaceId,
      name,
      configPath: options.configPath,
      signal: call.signal,
    });
  });
}

interface RequestMachineUserTokenParams {
  client: OperatorClient;
  workspaceId: string;
  name: string;
  configPath: GetMachineUserTokenOptions["configPath"];
  signal: AbortSignal | undefined;
}

async function requestMachineUserToken(
  params: RequestMachineUserTokenParams,
): Promise<MachineUserTokenInfo> {
  const { client, workspaceId, name, configPath, signal } = params;
  const loaded = await loadConfigFile(configPath);
  const { application, invoker } = await resolveTokenTarget({
    client,
    workspaceId,
    loaded,
    machineUser: name,
  });

  // Get machine user
  const machineUser = await getOrThrow(
    async () =>
      (
        await client.getAuthMachineUser({
          workspaceId,
          authNamespace: invoker.namespace,
          name: invoker.machineUserName,
        })
      ).machineUser,
    {
      code: "MACHINE_USER_NOT_FOUND",
      message: `Machine user ${invoker.machineUserName} not found.`,
      context: { authNamespace: invoker.namespace, machineUser: invoker.machineUserName },
    },
  );

  // Fetch machine user token
  const resp = await fetchMachineUserToken(
    application.url,
    machineUser.clientId,
    machineUser.clientSecret,
    signal,
  );
  const expiresAt = new Date();
  expiresAt.setSeconds(expiresAt.getSeconds() + resp.expires_in);

  return {
    accessToken: resp.access_token,
    tokenType: resp.token_type,
    expiresAt: expiresAt.toISOString(),
  };
}

/**
 * Get a machine user access token for the current application.
 * @param options - Token retrieval options
 * @returns Machine user token info
 */
export async function getMachineUserToken(
  options: GetMachineUserTokenOptions,
): Promise<MachineUserTokenInfo> {
  return await getMachineUserTokenWith(defaultCliDeps, options);
}

/**
 * {@link getMachineUserToken} with the given Platform access.
 * @param deps - Platform access
 * @param options - Token retrieval options
 * @returns Machine user token info
 */
export async function getMachineUserTokenWith(
  deps: CliDeps,
  options: GetMachineUserTokenOptions,
): Promise<MachineUserTokenInfo> {
  return await getMachineUserTokenInternal(deps, options);
}

export const tokenCommand = defineAppCommand({
  name: "token",
  description: "Get an access token for a machine user.",
  args: z.strictObject({
    ...deploymentArgs,
    name: arg(z.string().optional(), {
      positional: true,
      description:
        "Machine user name, or `<auth>/<name>` to name its Auth service too. Falls back to TAILOR_PLATFORM_MACHINE_USER_NAME, then the active profile's default machine user.",
    }),
  }),
  run: async (args) => {
    // Execute machineuser token logic
    const token = await getMachineUserTokenInternal(cliDeps(args), {
      name: args.name,
      nameSource: resolveMachineUserInputSource(args.name, process.argv.slice(2), {
        valueIsExplicit: args.name !== undefined,
      }),
      workspaceId: args["workspace-id"],
      profile: args.profile,
      configPath: args.config,
    });

    // Show machine user token info
    // TODO: remove this transformation
    const tokenInfo = {
      access_token: token.accessToken,
      token_type: token.tokenType,
      expires_at: token.expiresAt,
    };
    logger.out(tokenInfo);
  },
});
