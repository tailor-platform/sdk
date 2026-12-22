import { arg } from "@politty/zod";
import { z } from "zod";
import { defineAppCommand } from "#/cli/args/command";
import { errorSummary } from "#/cli/errors/errors";
import { defaultPlatformBaseUrl, initOAuth2Client, isDefaultPlatform } from "#/cli/platform/client";
import {
  deleteUserTokens,
  hasAnyUserTokenEntry,
  hasUserTokenEntry,
  loadStoredUserTokens,
  readPlatformConfig,
  requireSelectedProfile,
  withPlatformConfigLock,
  writePlatformConfig,
} from "#/cli/platform/context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";

export const logoutCommand = defineAppCommand({
  name: "logout",
  description: "Logout from Tailor Platform.",
  args: z.strictObject({
    profile: arg(z.string().optional(), {
      alias: "p",
      description:
        "Workspace profile whose user to log out, using the profile's platform settings.",
      env: "TAILOR_PLATFORM_PROFILE",
    }),
  }),
  run: async (args) => {
    await withPlatformConfigLock(() => logout(args.profile));
  },
});

async function logout(profileOption: string | undefined) {
  const pfConfig = await readPlatformConfig();
  const {
    profile,
    user: currentUser,
    platformConfig,
  } = requireSelectedProfile(pfConfig, profileOption);
  const deletesDefaultToken = isDefaultPlatform(platformConfig);
  const lookupOptions = profile ? { allowLegacyUserKey: true } : undefined;
  if (!currentUser) {
    logger.info("You are not logged in.");
    printMutationResult({ changed: false, user: null, revoked: false });
    return;
  }
  const hasDefaultUserToken = () =>
    hasUserTokenEntry(pfConfig, currentUser, { platformUrl: defaultPlatformBaseUrl });
  const shouldClearCurrentUser = () =>
    pfConfig.current_user === currentUser &&
    (deletesDefaultToken
      ? !hasDefaultUserToken()
      : !hasAnyUserTokenEntry(pfConfig, currentUser) && !hasDefaultUserToken());
  let storedTokens: Awaited<ReturnType<typeof loadStoredUserTokens>>;
  let tokenLoadFailed = false;
  try {
    storedTokens = await loadStoredUserTokens(pfConfig, currentUser, {
      platformConfig,
      profile,
      ...lookupOptions,
    });
  } catch (error) {
    tokenLoadFailed = true;
    logger.warn(`Failed to revoke token: ${errorSummary(error)}`);
  }
  if (!storedTokens && !tokenLoadFailed) {
    logger.info("You are not logged in.");
    const clearsCurrentUser = shouldClearCurrentUser();
    if (clearsCurrentUser) {
      pfConfig.current_user = null;
    }
    writePlatformConfig(pfConfig);
    printMutationResult({ changed: clearsCurrentUser, user: currentUser, revoked: false });
    return;
  }

  let revoked = false;
  if (storedTokens) {
    try {
      const client = initOAuth2Client(platformConfig);
      const tokenTypeHint = storedTokens.refreshToken ? "refresh_token" : "access_token";
      await client.revoke(
        {
          accessToken: storedTokens.accessToken,
          refreshToken: storedTokens.refreshToken ?? null,
          expiresAt: Date.parse(storedTokens.userEntry.token_expires_at),
        },
        tokenTypeHint,
      );
      revoked = true;
    } catch (error) {
      logger.warn(`Failed to revoke token: ${error instanceof Error ? error.message : error}`);
    }
  }

  await deleteUserTokens(pfConfig, currentUser, platformConfig, lookupOptions);
  if (shouldClearCurrentUser()) {
    pfConfig.current_user = null;
  }
  writePlatformConfig(pfConfig);
  logger.success("Successfully logged out from Tailor Platform.");
  printMutationResult({ changed: true, user: currentUser, revoked });
}
