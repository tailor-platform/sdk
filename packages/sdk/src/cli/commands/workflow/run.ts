import { arg } from "@politty/zod";
import { z } from "zod";
import {
  configArg,
  durationArg,
  parseDuration,
  resolveMachineUserInputSource,
  workspaceArgs,
} from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { collectWarnings } from "#/cli/errors/warnings";
import { resolveArgOptions } from "#/cli/function/run";
import { executionRecord, printExecutionDetails } from "#/cli/function/run-function";
import { cliDeps } from "#/cli/platform/deps";
import { exitAfterOutput } from "#/cli/process/exit-after-output";
import { logger } from "#/cli/ui/logger";
import {
  assertPollInterval,
  assertWaitTimeout,
  assertWorkflowArg,
  workflowRunHints,
} from "#/cli/workflow/workflow-run";
import { workflowRunJobFunctionName } from "#/cli/workflow/workflow-run-labels";
import { executeWorkflowJobRun, type RunSource, type WorkflowJobRunProgressEvent } from "./run-job";

const PRUNE_COMMAND = "tailor workflow prune";

export const runCommand = defineAppCommand({
  name: "run",
  description:
    "Run a workflow job with the jobs it starts, as a temporary workflow without deploying.",
  args: z.strictObject({
    ...workspaceArgs,
    file: arg(z.string(), {
      positional: true,
      description: "Path to the file that defines the workflow job",
    }),
    job: arg(z.string().optional(), {
      description:
        "Workflow job to run, with the jobs it starts (matches the `name` field of createWorkflowJob). Optional when the file defines only one job.",
    }),
    arg: arg(z.string().optional(), {
      alias: "a",
      description: "JSON object to pass to the job as its input",
    }),
    "arg-file": arg(z.string().optional(), {
      description: "Path to a JSON file holding the object to pass to the job as its input",
    }),
    "machine-user": arg(z.string().optional(), {
      alias: "m",
      description:
        "Machine user name for authentication, or `<auth>/<name>` to name its Auth service too. Falls back to the active profile's default machine user.",
      env: "TAILOR_PLATFORM_MACHINE_USER_NAME",
    }),
    interval: arg(durationArg.default("3s"), {
      alias: "i",
      description: "Polling interval when waiting, at most 1m (e.g., '3s', '500ms', '1m')",
    }),
    timeout: arg(durationArg.optional(), {
      alias: "t",
      description:
        "Maximum time to wait for the run, not a limit on its jobs; waits without a limit when omitted (e.g., '30s', '10m')",
    }),
    ...configArg,
  }),
  notes: `The workflow job runs as a temporary workflow, so the job you are editing runs the way it does once deployed, without a deploy. The job is the first job of the temporary workflow, and every job it starts with \`.start()\` is registered with it. A job that calls \`.start()\` is suspended until the started job finishes and then continues with its result, so work that does not fit in one job is split into jobs and carried across them. The command waits for the whole run, prints the logs of every job and the result of the first job, and removes the temporary resources afterwards. A removal that gets no answer from the Platform within 30 seconds is given up on, together with the removals after it, and the command warns which resources may remain.

A single job is ended by the Platform after 5 minutes, and the run is reported as failed with a timeout error. The command waits until the run ends; \`--timeout\` limits how long it waits, not how long the jobs may run.

The file must export workflow jobs created with \`createWorkflowJob\`; a file that defines no workflow job is refused. Without \`--job\`, the run starts from the main job of the workflow the file exports as default, or from the only job when the file defines just one; \`--job\` selects another job to start from. A workflow whose main job is defined in another file is refused: pass the file that defines the job. The jobs it starts run from your files, not the ones already deployed under the same names. Besides the file's own jobs, the jobs of files in the config's \`workflow.files\` can be started; a \`.start()\` on a job or workflow imported directly from, or defined in, any other file outside \`workflow.files\` is refused. The input must be a JSON object (\`null\` is accepted too): unlike \`function run\`, a number, string, boolean, or array is refused before anything is created. \`tailor workflow scaffold\` scaffolds a workflow to start from.

When the wait stops (\`--timeout\` elapsed), the run keeps going and its temporary resources stay in place. The command prints the run ID; read the outcome with \`tailor workflow executions\`. \`${PRUNE_COMMAND}\` removes the resources of runs that have finished, and the next \`workflow run\` does the same before it starts. A run that finished within the last few minutes is left alone by that automatic sweep (and by \`tailor deploy\`), so the command still waiting for it can read its result; \`${PRUNE_COMMAND}\` removes it at once.`,
  examples: [
    {
      cmd: 'workflows/jobs.ts --job send-report --arg \'{"id":"42"}\'',
      desc: "Run one workflow job together with the jobs it starts",
    },
    {
      cmd: "workflows/jobs.ts --job process-order --arg-file ./order.json --timeout 30m",
      desc: "Run a job from a file of arguments and wait up to 30 minutes for the whole run",
    },
  ],
  run: async (args) => {
    await assertWritable({ profile: args.profile });
    const pollInterval = parseDuration(args.interval);
    assertPollInterval(pollInterval);
    const timeoutMs =
      args.timeout === undefined ? Number.POSITIVE_INFINITY : parseDuration(args.timeout);
    assertWaitTimeout(timeoutMs);
    const { arg: functionArg } = resolveArgOptions({
      arg: args.arg,
      argFile: args["arg-file"],
      watch: false,
      command: "workflow run",
    });
    const jobArg = assertWorkflowArg(functionArg?.value);

    let onInterrupt: (() => void) | undefined;
    const report = (event: WorkflowJobRunProgressEvent) => {
      if (event.type === "bundling") {
        logger.info(`Bundling job "${event.jobName}" with the jobs it starts...`);
      }
      if (event.type !== "started") return;
      logger.info(`Run ID: ${event.runId}  Execution ID: ${event.executionId}`);
      const hints = workflowRunHints({
        executionId: event.executionId,
        workspaceId: event.workspaceId,
        profile: args.profile,
      });
      onInterrupt = () => {
        logger.warn(
          `Stopped waiting. Run ${event.runId} keeps running; read it with ${hints.inspect}, then ${hints.prune}.`,
        );
        process.exit(130);
      };
      process.once("SIGINT", onInterrupt);
    };
    const { value, warnings } = await collectWarnings(() =>
      executeWorkflowJobRun(cliDeps(args), {
        file: args.file,
        job: args.job,
        arg: jobArg,
        machineUser: args["machine-user"],
        machineUserSource: resolveMachineUserInputSource(args["machine-user"]),
        configPath: args.config,
        profile: args.profile,
        workspaceId: args["workspace-id"],
        pollInterval,
        timeoutMs,
        report,
      }),
    ).finally(() => {
      if (onInterrupt) process.off("SIGINT", onInterrupt);
    });
    const { result, started, workspaceId, jobExecutions, prepared, source } = value;

    if (logger.jsonMode) {
      logger.out({
        ...executionRecord(prepared, result),
        runId: started.runId,
        executionId: started.executionId,
        workspaceId,
        jobName: source.mainJobName,
        jobExecutions,
        ...(warnings.length > 0 ? { warnings } : {}),
      });
    } else {
      if (result.success) logger.success("Execution succeeded");
      else logger.error("Execution failed");
      printExecutionDetails(
        {
          ...prepared,
          bundledCode: outcomeBundle({
            source,
            runId: started.runId,
            jobFunctionName: result.jobFunctionName,
            fallback: prepared.bundledCode,
          }),
        },
        result,
      );
    }
    if (!result.success) await exitAfterOutput(1);
  },
});

interface OutcomeBundleParams {
  /** What the run registered */
  source: RunSource;
  /** Id of the run, which names the job functions */
  runId: string;
  /** Job function the outcome was read from */
  jobFunctionName: string | undefined;
  /** Bundle to use when the job is not one of the registered ones */
  fallback: string;
}

/**
 * Pick the bundle of the job an outcome was read from, whose sourcemap maps the stack of its error.
 * @param params - What the run registered and which job reported
 * @returns Bundled code of that job
 */
export function outcomeBundle(params: OutcomeBundleParams): string {
  const match = params.source.jobs.find(
    (job) => workflowRunJobFunctionName(params.runId, job.jobName) === params.jobFunctionName,
  );
  return match?.code ?? params.fallback;
}
