import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { type PlatformClientConfig } from "#/cli/platform/client";
import {
  listUsersOnPlatform,
  readPlatformConfig,
  requireSelectedProfile,
  resolveUserTokenKey,
} from "#/cli/platform/context";
import { logger } from "#/cli/ui/logger";
import ml from "#/utils/multiline";

type PlatformConfig = Awaited<ReturnType<typeof readPlatformConfig>>;

type UserListInfo = {
  user: string;
  platformUrl: string | null;
  current: boolean;
};

/**
 * List the users that are logged in on a platform.
 * @param platformConfig - Platform to list; defaults to `TAILOR_PLATFORM_URL`, then the default platform
 * @returns The email of each user that has one, otherwise its user name
 */
export async function listLoggedInUsers(platformConfig?: PlatformClientConfig): Promise<string[]> {
  return listUsersOnPlatform((await readPlatformConfig()).users, platformConfig);
}

function activeCurrentUserKey(config: PlatformConfig, profileOption?: string): string | null {
  const { user, platformConfig } = requireSelectedProfile(config, profileOption);
  return user ? resolveUserTokenKey(config, user, platformConfig) : null;
}

function toUserListInfo(userKey: string, currentUserKey: string | null): UserListInfo {
  const separatorIndex = userKey.indexOf("|");
  const platformUrl = separatorIndex === -1 ? null : userKey.slice(0, separatorIndex);
  const user = separatorIndex === -1 ? userKey : userKey.slice(separatorIndex + 1);
  return {
    user,
    platformUrl,
    current: currentUserKey === userKey,
  };
}

function formatUserListInfo(info: UserListInfo): string {
  return `${info.user}${info.platformUrl ? ` [${info.platformUrl}]` : ""}${
    info.current ? " (current)" : ""
  }`;
}

export const listCommand = defineAppCommand({
  name: "list",
  description: "List all users.",
  args: z.strictObject({ profile: workspaceArgs.profile }),
  run: async (args) => {
    const config = await readPlatformConfig();
    const jsonOutput = logger.jsonMode;
    const currentUserKey = activeCurrentUserKey(config, args.profile);

    const users = Object.keys(config.users);
    if (users.length === 0) {
      logger.info(ml`
        No users found.
        Please login first using 'tailor login' command to register a user.
      `);
      logger.out([]);
      return;
    }

    const userInfos = users.map((user) => toUserListInfo(user, currentUserKey));
    if (jsonOutput) {
      logger.out([...new Set(userInfos.map((userInfo) => userInfo.user))]);
      return;
    }

    userInfos.forEach((userInfo) => {
      if (userInfo.current) {
        logger.success(formatUserListInfo(userInfo), { mode: "plain" });
      } else {
        logger.log(formatUserListInfo(userInfo));
      }
    });
  },
});
