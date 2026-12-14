import { Code, ConnectError } from "@connectrpc/connect";
import { z } from "zod";
import { confirmationArgs, SKIP_CONFIRMATION_SUGGESTION, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { cliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logBetaWarning } from "#/cli/ui/beta";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { prompt } from "#/cli/ui/prompt";
import { refineSandboxRef, sandboxRefArgs, sandboxRefFromArgs } from "./args";
import { describeSandboxRef, resolveSandbox } from "./resolve";

export const destroyCommand = defineAppCommand({
  name: "destroy",
  description:
    "Destroy a sandbox (beta). Its files are deleted, and a command running in it stops.",
  examples: [
    { cmd: "<sandbox-id>", desc: "Destroy a sandbox by ID" },
    { cmd: "--name chat-123 --yes", desc: "Destroy a sandbox by name without confirmation" },
  ],
  args: z
    .strictObject({
      ...workspaceArgs,
      ...sandboxRefArgs,
      ...confirmationArgs,
    })
    .superRefine(refineSandboxRef),
  run: async (args) => {
    logBetaWarning("sandbox");
    await assertWritable({ profile: args.profile });
    const { client, workspaceId } = await loadOperatorWorkspaceContext(cliDeps(args), {
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });
    const ref = sandboxRefFromArgs(args);
    const sandbox = await resolveSandbox(client, workspaceId, ref);
    const label = sandbox.name ? `"${sandbox.name}" (${sandbox.id})` : sandbox.id;

    if (!args.yes) {
      const confirmed = await prompt.confirm({
        message: `Destroy sandbox ${label}? Its files are deleted.`,
        suggestion: SKIP_CONFIRMATION_SUGGESTION,
      });
      if (!confirmed) {
        throw CLIError({
          code: "SANDBOX_DESTROY_CANCELLED",
          message: "Sandbox destroy cancelled.",
        });
      }
    }

    try {
      await client.destroySandbox({ workspaceId, sandboxId: sandbox.id });
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "SANDBOX_NOT_FOUND",
          message: `Sandbox ${describeSandboxRef(ref)} not found.`,
          cause: error,
        });
      }
      throw error;
    }

    logger.success(`Sandbox ${label} destroyed.`);
    printMutationResult({ changed: true, workspaceId, sandboxId: sandbox.id, name: sandbox.name });
  },
});
