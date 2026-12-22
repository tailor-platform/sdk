import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { deploymentArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { loadAuthApplication } from "#/cli/config/auth-applications";
import { loadConfigFile, type LoadedConfigFile } from "#/cli/config/config-loader";
import { CLIError } from "#/cli/errors/errors";
import { withCallSignal } from "#/cli/platform/call-signal";
import { type OperatorClient } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import { oauth2ClientAuths, type OAuth2ClientRef, resolveOAuth2Client } from "./resolve";
import { type OAuth2ClientCredentials, toOAuth2ClientCredentials } from "./transform";

export interface GetOAuth2ClientOptions {
  name: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  configPath?: string | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

interface ResolveOAuth2ClientTargetParams {
  client: OperatorClient;
  workspaceId: string;
  loaded: LoadedConfigFile;
  value: string;
}

async function resolveOAuth2ClientTarget(
  params: ResolveOAuth2ClientTargetParams,
): Promise<OAuth2ClientRef> {
  const { client, workspaceId, loaded, value } = params;
  if (loaded.kind === "workspace") {
    return resolveOAuth2Client({ value, auths: oauth2ClientAuths(loaded) });
  }
  const { authNamespace } = await loadAuthApplication({
    client,
    workspaceId,
    name: loaded.config.name,
  });
  const auth = oauth2ClientAuths(loaded).find(({ name }) => name === authNamespace);
  return resolveOAuth2Client({
    value,
    auths: [{ name: authNamespace, oauth2Clients: auth?.oauth2Clients }],
  });
}

/**
 * Get OAuth2 client credentials. The name may name its Auth service as `<auth>/<name>`.
 * @param options - OAuth2 client lookup options
 * @returns OAuth2 client credentials
 */
export async function getOAuth2Client(
  options: GetOAuth2ClientOptions,
): Promise<OAuth2ClientCredentials> {
  return await getOAuth2ClientWith(defaultCliDeps, options);
}

/**
 * {@link getOAuth2Client} with the given Platform access.
 * @param deps - Platform access
 * @param options - OAuth2 client lookup options
 * @returns OAuth2 client credentials
 */
export async function getOAuth2ClientWith(
  deps: CliDeps,
  options: GetOAuth2ClientOptions,
): Promise<OAuth2ClientCredentials> {
  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options.profile,
      workspaceId: options.workspaceId,
      call,
    });
    const loaded = await loadConfigFile(options.configPath);
    const { authNamespace, name } = await resolveOAuth2ClientTarget({
      client,
      workspaceId,
      loaded,
      value: options.name,
    });

    try {
      const { oauth2Client } = await client.getAuthOAuth2Client({
        workspaceId,
        namespaceName: authNamespace,
        name,
      });

      return toOAuth2ClientCredentials(
        assertDefined(oauth2Client, "oauth2Client missing in response"),
      );
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "OAUTH2_CLIENT_NOT_FOUND",
          message: `OAuth2 client '${options.name}' not found.`,
          context: { oauth2Client: options.name },
          cause: error,
        });
      }
      throw error;
    }
  });
}

export const getCommand = defineAppCommand({
  name: "get",
  description: "Get OAuth2 client credentials (including client secret).",
  args: z.strictObject({
    ...deploymentArgs,
    name: arg(z.string(), {
      positional: true,
      description: "OAuth2 client name, or `<auth>/<name>` to name its Auth service too",
    }),
  }),
  run: async (args) => {
    const credentials = await getOAuth2ClientWith(cliDeps(args), {
      name: args.name,
      workspaceId: args["workspace-id"],
      profile: args.profile,
      configPath: args.config,
    });

    logger.out(credentials);
  },
});
