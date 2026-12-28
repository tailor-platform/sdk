import { WorkflowJobExecution_Status } from "@tailor-platform/tailor-proto/workflow_resource_pb";
import { joinFunctionLogMessages } from "#/cli/function/function-execution";
import { isSuspendedCallRecord, readJobExecution } from "#/cli/workflow/script-workflow";
import type { OperatorClient } from "#/cli/platform/client";
import type { WorkflowJobExecutionInfo } from "#/cli/workflow/transform";
import type { FunctionExecution } from "@tailor-platform/tailor-proto/function_resource_pb";
import type { WorkflowExecution } from "@tailor-platform/tailor-proto/workflow_resource_pb";

interface LiveJobReaderParams {
  client: OperatorClient;
  workspaceId: string;
  pollInterval: number;
  deadline: number | undefined;
  signal: AbortSignal | undefined;
}

interface JobOutput {
  /** Whether the job had finished, so it is not read again */
  finished: boolean;
  logs: string;
  result?: string;
}

const FINISHED = new Set([
  WorkflowJobExecution_Status.SUCCESS,
  WorkflowJobExecution_Status.FAILED,
  WorkflowJobExecution_Status.CANCELED,
]);

/** Longest time one poll spends reading a job, so that a slow read does not hide the run ending. */
const LIVE_READ_TIMEOUT_MS = 5000;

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
  const finishedExecutions = new Map<string, FunctionExecution>();

  const withArg = <T extends WorkflowJobExecutionInfo>(row: T): T & { arg?: string } => {
    const { parentJobExecutionId, callIndex } = row.position ?? {};
    if (!parentJobExecutionId || callIndex == null) return row;
    const arg = args.get(callKey(parentJobExecutionId, callIndex));
    return arg === undefined ? row : { ...row, arg };
  };

  /**
   * Keep the argument of the call a job was waiting for when it returned `result`.
   * @param row - Job execution of the job
   * @param result - Result text of its function execution
   */
  const noteCall = (row: WorkflowExecution["jobExecutions"][number], result: string) => {
    // What a successful job returned is the user's own value, however it is shaped.
    if (row.status === WorkflowJobExecution_Status.SUCCESS) return;
    const call = parseSuspendedCall(result);
    if (call?.arg !== undefined) args.set(callKey(row.id, call.callIndex), call.arg);
  };

  // Half of what the pause to the next status check leaves of the wait, so that check still runs.
  const readDeadline = () => {
    const now = Date.now();
    const remaining = params.deadline === undefined ? Infinity : params.deadline - now;
    const spare = Math.max(0, remaining - params.pollInterval);
    return now + Math.floor(Math.min(LIVE_READ_TIMEOUT_MS, spare / 2));
  };

  const readRow = async (
    row: WorkflowExecution["jobExecutions"][number],
  ): Promise<JobOutput | undefined> => {
    const finished = FINISHED.has(row.status);
    const cached = outputs.get(row.id);
    const suspended = row.status === WorkflowJobExecution_Status.SUSPEND;
    // A job that runs again keeps the logs read while it was suspended.
    if (!finished && !suspended) return cached;
    if (finished && cached?.finished) return cached;
    // A poll that cannot read a job reports what it had and the next one reads again.
    const job = await readJobExecution({
      ...params,
      executionId: row.executionId,
      deadline: readDeadline(),
      attempts: 1,
    }).catch(() => undefined);
    params.signal?.throwIfAborted();
    if (!job) return cached;
    if (finished) finishedExecutions.set(row.executionId, job);
    noteCall(row, job.result);
    const returned =
      finished &&
      job.result !== "" &&
      (row.status === WorkflowJobExecution_Status.SUCCESS || !isSuspendedCallRecord(job.result));
    const output = {
      finished,
      logs: joinFunctionLogMessages(job.logEntries),
      ...(returned ? { result: job.result } : {}),
    };
    outputs.set(row.id, output);
    return output;
  };

  return {
    withArg,
    noteCall,
    /**
     * What was last read of a job, for one that can no longer be read.
     * @param rowId - Job execution of the job
     * @returns What was read, or undefined when nothing was
     */
    output: (rowId: string) => outputs.get(rowId),
    /**
     * The function execution read of a finished job, which holds all the job will ever report.
     * @param executionId - Function execution of the job
     * @returns What was read, or undefined when the job was not read after it finished
     */
    finishedExecution: (executionId: string) => finishedExecutions.get(executionId),
    async read<T extends WorkflowJobExecutionInfo>(execution: WorkflowExecution, rows: T[]) {
      const read = await Promise.all(
        execution.jobExecutions.map(async (row) =>
          row.kind.case === "jobFunction" ? await readRow(row) : undefined,
        ),
      );
      return rows.map((row, index) => {
        const { finished: _, ...output } = read[index] ?? {};
        return { ...withArg(row), ...output };
      });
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
