import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { z } from "zod";
import { confirmationArgs, recoveryContextArgs, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { deployLockHeldMessage } from "#/cli/platform/deploy-lock";
import { cliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { printMutationResult } from "#/cli/ui/mutation-result";
import { prompt } from "#/cli/ui/prompt";
import ml from "#/utils/multiline";
import { currentLockHolder } from "./current";
import type { DeployLockHolder } from "#/cli/errors/warnings";

export const releaseLockCommand = defineAppCommand({
  name: "release",
  description: "Force-release a workspace's deploy lock that another run holds.",
  notes: ml`
    A run releases its lock when it ends, and the lock of a run that was killed ends by itself within about a minute, so this command is for a run that is still going and must not go on.

    That run stops changing the workspace when it notices that its lock is gone, which can take up to a minute, and what it changed until then stays. A TailorDB migration it started may still be running.
  `,
  args: z.strictObject({
    ...workspaceArgs,
    "lock-id": arg(z.string().min(1), {
      description: "ID of the lock to release, which `tailor workspace lock get` shows",
    }),
    ...confirmationArgs,
  }),
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const { client, workspaceId } = await loadOperatorWorkspaceContext(cliDeps(args), {
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });
    const lockId = args["lock-id"];
    const notCurrent = (holder?: DeployLockHolder, cause?: unknown) =>
      CLIError({
        code: "DEPLOY_LOCK_NOT_CURRENT",
        message: `Lock ${lockId} is not the current deploy lock of workspace ${workspaceId}, so nothing was released.`,
        details: holder && deployLockHeldMessage(workspaceId, holder),
        next: {
          command: "tailor",
          args: [
            "workspace",
            "lock",
            "get",
            ...recoveryContextArgs({ workspaceId, profile: args.profile }),
          ],
        },
        context: { workspaceId, lockId, ...(holder && { holder }) },
        cause,
      });

    const holder = await currentLockHolder(client, workspaceId);
    if (holder?.lockId !== lockId) throw notCurrent(holder);

    logger.warn(
      `${deployLockHeldMessage(workspaceId, holder)} Releasing the lock stops that run partway, and what it changed until then stays.`,
    );
    if (!args.yes) {
      const confirmed = await prompt.confirm({
        message: "Release the lock?",
        default: false,
      });
      if (!confirmed) {
        throw CLIError({
          code: "DEPLOY_LOCK_RELEASE_CANCELLED",
          message: "The deploy lock was not released.",
        });
      }
    }

    try {
      await client.forceReleaseDeployLock({ workspaceId, lockId });
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.FailedPrecondition) {
        throw notCurrent(undefined, error);
      }
      throw error;
    }
    logger.success(`Released the deploy lock of workspace ${workspaceId}.`);
    printMutationResult({ changed: true, workspaceId, lockId });
  },
});
