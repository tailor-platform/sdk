import { WorkflowJobExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { joinFunctionLogMessages } from "#/cli/function/function-execution";
import { isSuspendedCallRecord, readJobExecution } from "#/cli/workflow/script-workflow";
import type { OperatorClient } from "#/cli/platform/client";
import type { WorkflowJobExecutionInfo } from "#/cli/workflow/transform";
import type { WorkflowExecution } from "@tailor-platform/tailor-proto/workflow_resource_pb";

interface LiveJobReaderParams {
  client: OperatorClient;
  workspaceId: string;
  pollInterval: number;
  deadline: number | undefined;
  signal: AbortSignal | undefined;
}

interface JobOutput {
  logs: string;
  result?: string;
}

const FINISHED = new Set([
  WorkflowJobExecution_Status.SUCCESS,
  WorkflowJobExecution_Status.FAILED,
  WorkflowJobExecution_Status.CANCELED,
]);

const callKey = (parentId: string, callIndex: number) => `${parentId}:${callIndex}`;

/**
 * Read what the jobs of a going run show: the output of the finished ones, and the argument a
 * suspended one gave the job or wait it waits for, which its function execution holds until it
 * resumes.
 * @param params - Platform access and the limits of the wait
 * @returns A reader that keeps what it has read between polls
 */
export function createLiveJobReader(params: LiveJobReaderParams) {
  const outputs = new Map<string, JobOutput>();
  const args = new Map<string, string>();

  const withArg = <T extends WorkflowJobExecutionInfo>(row: T): T & { arg?: string } => {
    const { parentJobExecutionId, callIndex } = row.position ?? {};
    if (!parentJobExecutionId || callIndex == null) return row;
    const arg = args.get(callKey(parentJobExecutionId, callIndex));
    return arg === undefined ? row : { ...row, arg };
  };

  const readRow = async (
    row: WorkflowExecution["jobExecutions"][number],
  ): Promise<JobOutput | undefined> => {
    const finished = FINISHED.has(row.status);
    if (!finished && row.status !== WorkflowJobExecution_Status.SUSPEND) return undefined;
    const cached = outputs.get(row.executionId);
    if (finished && cached) return cached;
    // A poll that cannot read a job reports it without its output and the next one reads again.
    const job = await readJobExecution({ ...params, executionId: row.executionId }).catch(
      () => undefined,
    );
    params.signal?.throwIfAborted();
    if (!job) return undefined;
    const logs = joinFunctionLogMessages(job.logEntries);
    if (!finished) {
      const call = parseSuspendedCall(job.result);
      if (call?.arg !== undefined) args.set(callKey(row.id, call.callIndex), call.arg);
      return { logs };
    }
    const returned =
      job.result !== "" &&
      (row.status === WorkflowJobExecution_Status.SUCCESS || !isSuspendedCallRecord(job.result));
    const output = { logs, ...(returned ? { result: job.result } : {}) };
    outputs.set(row.executionId, output);
    return output;
  };

  return {
    withArg,
    async read<T extends WorkflowJobExecutionInfo>(execution: WorkflowExecution, rows: T[]) {
      const read = await Promise.all(
        execution.jobExecutions.map(async (row) =>
          row.kind.case === "jobFunction" ? await readRow(row) : undefined,
        ),
      );
      return rows.map((row, index) => ({ ...withArg(row), ...read[index] }));
    },
  };
}

function parseSuspendedCall(result: string): { callIndex: number; arg?: string } | undefined {
  if (!isSuspendedCallRecord(result)) return undefined;
  const record = JSON.parse(result) as { call_index: unknown; arg?: unknown };
  if (typeof record.call_index !== "number") return undefined;
  return {
    callIndex: record.call_index,
    ...(record.arg === undefined ? {} : { arg: JSON.stringify(record.arg) }),
  };
}
