import { arg } from "@politty/zod";
import { z } from "zod";
import { workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { cliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { pruneHint, reclaimWorkflowRuns } from "#/cli/workflow/workflow-run";

export const pruneCommand = defineAppCommand({
  name: "prune",
  description:
    "Remove the temporary resources that `workflow run` and `function run --async` left behind.",
  args: z.strictObject({
    ...workspaceArgs,
    "include-unlabeled": arg(z.boolean().default(false), {
      description:
        "Also remove resources named `tmp-run-…` or `tmp-fn-…` that carry no run label (a run that was cut off before it labeled them)",
    }),
  }),
  notes: `Removes the workflow, job functions and functions of every \`workflow run\`, and the function of every \`function run --async\`, that has finished, at once. A run that is still executing is left alone. A run that shows no execution and was created less than a minute ago is left too, because another command may be about to start it; this includes a finished run whose workflow an earlier removal already deleted while its other resources remain. The command lists such runs and says when to run it again.

A resource whose name starts with \`tmp-run-\` or \`tmp-fn-\` but that carries no run label is reported and left in place, because the name alone does not prove \`workflow run\` or \`function run --async\` created it. When it is a leftover of an interrupted run, \`--include-unlabeled\` removes it.`,
  examples: [
    { cmd: "", desc: "Remove the resources of finished runs" },
    {
      cmd: "--include-unlabeled",
      desc: "Also remove `tmp-run-…` and `tmp-fn-…` resources that have no label",
    },
  ],
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const { client, workspaceId } = await loadOperatorWorkspaceContext(cliDeps(args), {
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });
    const now = new Date();
    const result = await reclaimWorkflowRuns({
      client,
      workspaceId,
      profile: args.profile,
      now,
      ignoreFinishedGrace: true,
      includeUnlabeled: args["include-unlabeled"],
    });

    if (logger.jsonMode) {
      logger.out({
        removed: result.removed,
        unlabeled: { kept: result.keptUnlabeled, removed: result.removedUnlabeled },
        deferred: result.deferred.map(({ name, retryAt }) => ({
          name,
          retryAt: retryAt.toISOString(),
        })),
      });
      return;
    }
    logger.success(`Removed ${result.removed.length} finished run(s).`);
    if (result.removedUnlabeled.length > 0) {
      logger.success(`Removed ${result.removedUnlabeled.length} unlabeled resource(s):`);
      for (const { kind, name } of result.removedUnlabeled) {
        logger.log(`  ${kind} ${name}`);
      }
    }
    if (result.deferred.length > 0) {
      logger.warn(
        `Left ${result.deferred.length} run(s) that show no execution and were created less than a minute ago, ` +
          "because another command may be about to start them or an earlier removal already deleted their workflow:",
      );
      for (const { name } of result.deferred) {
        logger.log(`  ${name}`);
      }
      const retryMs = Math.max(...result.deferred.map(({ retryAt }) => retryAt.getTime()));
      const hint = pruneHint({
        workspaceId,
        profile: args.profile,
        includeUnlabeled: args["include-unlabeled"],
      });
      logger.log(
        `After ${Math.ceil((retryMs - now.getTime()) / 1000)} second(s), ${hint} removes them unless they have started by then.`,
      );
    }
    if (result.keptUnlabeled.length > 0) {
      logger.warn(
        `Left ${result.keptUnlabeled.length} resource(s) named \`tmp-run-…\` or \`tmp-fn-…\` that carry no run label, ` +
          "so they may not belong to `workflow run`:",
      );
      for (const { kind, name } of result.keptUnlabeled) {
        logger.log(`  ${kind} ${name}`);
      }
      logger.log(
        `If they are leftovers of an interrupted run, ${pruneHint({ workspaceId, profile: args.profile, includeUnlabeled: true })} removes them.`,
      );
    }
  },
});
