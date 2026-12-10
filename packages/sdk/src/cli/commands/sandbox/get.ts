import { arg } from "@politty/zod";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logBetaWarning } from "#/cli/ui/beta";
import { logger } from "#/cli/ui/logger";
import { resolveSandbox } from "./resolve";
import { type SandboxInfo, toSandboxInfo } from "./transform";

export const sandboxRefArgs = {
  sandbox: arg(z.string(), {
    positional: true,
    description: "Sandbox ID, or the name of a sandbox that is not destroyed",
  }),
};

export interface GetSandboxOptions {
  /** Sandbox ID, or the name of a sandbox that is not destroyed. */
  sandbox: string;
  workspaceId?: string | undefined;
  profile?: string | undefined;
}

/**
 * Get a sandbox by ID or name.
 *
 * **Beta:** This API may change in future releases.
 * @param options - Sandbox lookup options
 * @returns Sandbox information
 */
export async function getSandbox(options: GetSandboxOptions): Promise<SandboxInfo> {
  const { client, workspaceId } = await loadOperatorWorkspaceContext({
    profile: options.profile,
    workspaceId: options.workspaceId,
  });
  return toSandboxInfo(await resolveSandbox(client, workspaceId, options.sandbox));
}

export const getCommand = defineAppCommand({
  name: "get",
  description: "Get sandbox details (beta).",
  args: z.strictObject({
    ...workspaceArgs,
    ...sandboxRefArgs,
  }),
  run: async (args) => {
    logBetaWarning("sandbox");
    const sandbox = await getSandbox({
      sandbox: args.sandbox,
      workspaceId: args["workspace-id"],
      profile: args.profile,
    });
    logger.out(sandbox);
  },
});
