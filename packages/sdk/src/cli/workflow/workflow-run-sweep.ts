import { reportWarning } from "#/cli/errors/warnings";
import { pruneHint, reclaimFinishedWorkflowRuns } from "#/cli/workflow/workflow-run";
import type { OperatorClient } from "#/cli/platform/client";

interface SweepBeforeRunParams {
  client: OperatorClient;
  workspaceId: string;
  profile: string | undefined;
}

/**
 * Remove the resources of finished runs before a new run starts, and warn about resources named
 * like a run's that carry no run label, which the sweep leaves in place.
 * @param params - Workspace to sweep and the profile the run uses
 */
export async function sweepBeforeRun(params: SweepBeforeRunParams): Promise<void> {
  const { client, workspaceId, profile } = params;
  const swept = await reclaimFinishedWorkflowRuns({
    client,
    workspaceId,
    profile,
    now: new Date(),
  });
  if (swept && swept.keptUnlabeled.length > 0) {
    reportWarning({
      type: "unlabeledRunResourcesKept",
      message:
        `${swept.keptUnlabeled.length} resource(s) named \`tmp-run-…\` or \`tmp-fn-…\` carry no run label and were left in place. ` +
        `If they are leftovers of an interrupted run, ${pruneHint({ workspaceId, profile, includeUnlabeled: true })} removes them.`,
      context: { resources: swept.keptUnlabeled.map(({ kind, name }) => ({ kind, name })) },
    });
  }
}
