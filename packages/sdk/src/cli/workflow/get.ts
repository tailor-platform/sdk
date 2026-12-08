import { Code, ConnectError } from "@connectrpc/connect";
import { CLIError } from "#/cli/errors/errors";
import { type initOperatorClient } from "#/cli/platform/client";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { type WorkflowInfo, toWorkflowInfo } from "./transform";

type WorkflowLike = {
  name: string;
};

export type GetWorkflowTypedOptions<W extends WorkflowLike = WorkflowLike> = {
  workflow: W;
  workspaceId?: string | undefined;
  profile?: string | undefined;
};

/**
 * Resolve a workflow definition by name.
 * @param client - Operator client
 * @param workspaceId - Workspace ID
 * @param name - Workflow name
 * @returns Resolved workflow
 */
export async function resolveWorkflow(
  client: Awaited<ReturnType<typeof initOperatorClient>>,
  workspaceId: string,
  name: string,
) {
  const { workflow } = await client.getWorkflowByName({
    workspaceId,
    workflowName: name,
  });
  if (!workflow) {
    throw CLIError({ code: "WORKFLOW_NOT_FOUND", message: `Workflow '${name}' not found.` });
  }
  return workflow;
}

/**
 * Get a workflow by name and return CLI-friendly info.
 * @param options - Workflow lookup options
 * @returns Workflow information
 */
export async function getWorkflow<W extends WorkflowLike>(
  options: GetWorkflowTypedOptions<W>,
): Promise<WorkflowInfo> {
  const name = options.workflow.name;
  const { client, workspaceId } = await loadOperatorWorkspaceContext({
    profile: options.profile,
    workspaceId: options.workspaceId,
  });

  try {
    const workflow = await resolveWorkflow(client, workspaceId, name);
    return toWorkflowInfo(workflow);
  } catch (error) {
    if (error instanceof ConnectError && error.code === Code.NotFound) {
      throw CLIError({
        code: "WORKFLOW_NOT_FOUND",
        message: `Workflow '${name}' not found.`,
        cause: error,
      });
    }
    throw error;
  }
}
