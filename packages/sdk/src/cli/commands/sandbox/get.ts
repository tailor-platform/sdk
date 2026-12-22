import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { withCallSignal } from "#/cli/platform/call-signal";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logBetaWarning } from "#/cli/ui/beta";
import { logger } from "#/cli/ui/logger";
import { refineSandboxRef, sandboxRefArgs, sandboxRefFromArgs } from "./args";
import { resolveSandbox, type SandboxRef } from "./resolve";
import { type SandboxInfo, toSandboxInfo } from "./transform";

/** Options of {@link getSandbox}: the sandbox ID or name, and where to look. */
export type GetSandboxOptions = SandboxRef & {
  workspaceId?: string | undefined;
  profile?: string | undefined;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
};

/**
 * Get a sandbox by ID, or by the name of a sandbox that is not destroyed.
 *
 * **Beta:** This API may change in future releases.
 * @param options - Sandbox lookup options
 * @returns Sandbox information
 */
export async function getSandbox(options: GetSandboxOptions): Promise<SandboxInfo> {
  return getSandboxWith(defaultCliDeps, options);
}

/**
 * {@link getSandbox} with the given Platform access.
 * @param deps - Platform access
 * @param options - Sandbox lookup options
 * @returns Sandbox information
 */
export async function getSandboxWith(
  deps: CliDeps,
  options: GetSandboxOptions,
): Promise<SandboxInfo> {
  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options.profile,
      workspaceId: options.workspaceId,
      call,
    });
    return toSandboxInfo(await resolveSandbox(client, workspaceId, options));
  });
}

export const getCommand = defineAppCommand({
  name: "get",
  description: "Get sandbox details (beta).",
  examples: [
    { cmd: "<sandbox-id>", desc: "Get a sandbox by ID" },
    { cmd: "--name chat-123", desc: "Get a sandbox by name" },
  ],
  args: z
    .strictObject({
      ...workspaceArgs,
      ...sandboxRefArgs,
    })
    .superRefine(refineSandboxRef),
  run: async (args) => {
    logBetaWarning("sandbox");
    const sandbox = await getSandboxWith(cliDeps(args), {
      ...sandboxRefFromArgs(args),
      workspaceId: args["workspace-id"],
      profile: args.profile,
    });
    logger.out(sandbox);
  },
});
