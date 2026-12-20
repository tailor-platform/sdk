/* oxlint-disable typescript/no-explicit-any */
import { AsyncLocalStorage } from "node:async_hooks";
import { START_DEFAULT, getRegisteredJob } from "../configure/services/workflow/registry";
import {
  buildJobContext,
  clearWorkflowTestEnv,
  readWorkflowTestEnv,
  writeWorkflowTestEnv,
} from "../configure/services/workflow/test-env-key";
import { platformSerialize } from "../utils/test/platform-serialize";
import type { Workflow, WorkflowJob } from "../configure/services/workflow";
import type { TailorEnv } from "../runtime/types";
import type { PlatformWorkflowAPI } from "../runtime/workflow";

type AnyWorkflowJob = WorkflowJob<string, any, any>;
type AnyWorkflow = Workflow<AnyWorkflowJob>;

type WorkflowInput<W extends AnyWorkflow> =
  W["mainJob"] extends WorkflowJob<string, infer I, any> ? I : never;
type WorkflowOutput<W extends AnyWorkflow> =
  W["mainJob"] extends WorkflowJob<string, any, infer O> ? Awaited<O> : never;

type GlobalWithTailor = {
  tailor?: {
    workflow?: PlatformWorkflowAPI;
  };
};

type StartRecord = {
  jobName: string;
  args: unknown;
} & (
  | {
      status: "fulfilled";
      result: unknown;
    }
  | {
      status: "rejected";
      error: unknown;
    }
);

interface LocalExecution {
  jobName: string;
  records: StartRecord[];
  cursor: number;
  pending?: PendingStart;
  ended: boolean;
}

// A branch that outlives its pass still starts jobs on that pass, not on the one running by then.
const executions = new AsyncLocalStorage<LocalExecution>();

class PendingStart {
  constructor(
    readonly jobName: string,
    readonly args: unknown,
  ) {}
}

/** **Beta:** This API may change in future releases. */
export interface RunWorkflowLocallyOptions {
  /** Env passed to workflow job bodies during this local run. */
  env?: TailorEnv;
}

/**
 * Run a workflow's main job and dependent job starts locally with real job bodies.
 *
 * **Beta:** This API may change in future releases.
 *
 * Use this for local full-chain workflow tests. Regular `.start()` calls
 * delegate to the platform workflow runtime and should be mocked with
 * `mockWorkflow()` when you are not intentionally running the local chain.
 * @param workflow - Workflow definition to run
 * @returns The main job output
 */
export function runWorkflowLocally<W extends Workflow<WorkflowJob<string, undefined, any>>>(
  workflow: W,
): Promise<WorkflowOutput<W>>;
/**
 * Run a no-input workflow locally with optional runner settings.
 *
 * **Beta:** This API may change in future releases.
 * @param workflow - Workflow definition to run
 * @param args - Must be `undefined` for no-input workflows
 * @param options - Local runner options
 * @returns The main job output
 */
export function runWorkflowLocally<W extends Workflow<WorkflowJob<string, undefined, any>>>(
  workflow: W,
  args: undefined,
  options?: RunWorkflowLocallyOptions,
): Promise<WorkflowOutput<W>>;
/**
 * Run a workflow locally with real job bodies.
 *
 * **Beta:** This API may change in future releases.
 * @param workflow - Workflow definition to run
 * @param args - Arguments passed to the workflow's main job
 * @param options - Local runner options
 * @returns The main job output
 */
export function runWorkflowLocally<W extends AnyWorkflow>(
  workflow: W,
  args: WorkflowInput<W>,
  options?: RunWorkflowLocallyOptions,
): Promise<WorkflowOutput<W>>;
export async function runWorkflowLocally<W extends AnyWorkflow>(
  workflow: W,
  args?: WorkflowInput<W>,
  options?: RunWorkflowLocallyOptions,
): Promise<WorkflowOutput<W>> {
  const root = globalThis as unknown as GlobalWithTailor;
  const previousTailor = root.tailor;
  const previousEnv = readWorkflowTestEnv();
  const hasPreviousEnv = previousEnv !== undefined;

  if (options?.env !== undefined) {
    writeWorkflowTestEnv({ ...options.env });
  }

  root.tailor = {
    ...previousTailor,
    workflow: createLocalWorkflowRuntime(previousTailor?.workflow),
  };

  try {
    return (await runJob(workflow.mainJob.name, args)) as WorkflowOutput<W>;
  } finally {
    if (previousTailor) {
      root.tailor = previousTailor;
    } else {
      delete root.tailor;
    }

    if (options?.env !== undefined) {
      if (hasPreviousEnv) {
        writeWorkflowTestEnv(previousEnv);
      } else {
        clearWorkflowTestEnv();
      }
    }
  }
}

function execJobFunction(jobName: string, args?: unknown): unknown {
  const execution = executions.getStore();
  if (!execution) {
    throw new Error(
      `Cannot start workflow job "${jobName}" outside runWorkflowLocally() job execution.`,
    );
  }
  if (execution.pending) {
    throw execution.pending;
  }
  if (execution.ended) {
    throw new Error(
      `Cannot start workflow job "${jobName}" after the "${execution.jobName}" job body calling it has finished.`,
    );
  }

  const serializedArgs = platformSerialize(args);
  const index = execution.cursor;
  execution.cursor += 1;

  const cached = execution.records[index];
  if (cached) {
    assertSameStart(cached, jobName, serializedArgs);
    if (cached.status === "rejected") {
      throw cached.error;
    }
    return platformSerialize(cached.result);
  }

  const pending = new PendingStart(jobName, serializedArgs);
  execution.pending = pending;
  throw pending;
}

async function runJob(name: string, args?: unknown): Promise<unknown> {
  const body = getRegisteredJob(name);
  if (!body) {
    return null;
  }

  const records: StartRecord[] = [];

  for (;;) {
    const execution: LocalExecution = { jobName: name, records, cursor: 0, ended: false };

    try {
      const out = await executions.run(execution, () =>
        body(platformSerialize(args), buildJobContext()),
      );
      if (execution.pending) {
        await settlePendingStart(records, execution.pending);
        continue;
      }
      if (execution.cursor !== records.length) {
        throw new Error(
          `Workflow job start sequence changed while replaying "${name}". Expected ${records.length} start(s), but replay reached ${execution.cursor}.`,
        );
      }
      return platformSerialize(out);
    } catch (cause) {
      if (cause instanceof PendingStart && cause !== execution.pending) {
        throw new Error(
          `Workflow job "${cause.jobName}" was started while replaying "${name}" from a callback that an earlier pass of the job body scheduled. Create a queue or limiter that runs the callbacks calling .start() inside the job body.`,
          { cause },
        );
      }
      const pending = execution.pending;
      if (pending) {
        await settlePendingStart(records, pending);
        continue;
      }
      throw cause;
    } finally {
      execution.ended = true;
    }
  }
}

async function settlePendingStart(records: StartRecord[], pending: PendingStart): Promise<void> {
  try {
    records.push({
      jobName: pending.jobName,
      args: pending.args,
      status: "fulfilled",
      result: await runJob(pending.jobName, pending.args),
    });
  } catch (error) {
    records.push({
      jobName: pending.jobName,
      args: pending.args,
      status: "rejected",
      error,
    });
  }
}

function assertSameStart(record: StartRecord, jobName: string, args: unknown): void {
  if (record.jobName === jobName && JSON.stringify(record.args) === JSON.stringify(args)) {
    return;
  }

  throw new Error(
    `Workflow job start sequence changed while replaying. Expected ${record.jobName}(${JSON.stringify(record.args)}), but got ${jobName}(${JSON.stringify(args)}).`,
  );
}

function createLocalWorkflowRuntime(
  previous: PlatformWorkflowAPI | undefined,
): PlatformWorkflowAPI {
  const startWorkflow: PlatformWorkflowAPI["startWorkflow"] = async (name, args, options) => {
    if (previous) {
      return await previous.startWorkflow(name, args, options);
    }
    platformSerialize(args);
    return START_DEFAULT;
  };
  const resumeWorkflowExecution: PlatformWorkflowAPI["resumeWorkflowExecution"] = async (
    executionId,
  ) => {
    if (previous) {
      return await previous.resumeWorkflowExecution(executionId);
    }
    return executionId;
  };

  return {
    execJobFunction,
    startWorkflow,
    resumeWorkflowExecution,
    wait: (key, payload) => {
      if (previous) {
        return previous.wait(key, payload);
      }
      throw new Error(
        `No wait handler for "${key}". Acquire mockWorkflow() and call setWaitHandler(...).`,
      );
    },
    resolve: async (executionId, key, callback) => {
      if (previous) {
        await previous.resolve(executionId, key, callback);
        return;
      }
      throw new Error(
        "No resolve handler. Acquire mockWorkflow() and call setResolveHandler(...).",
      );
    },
  };
}
