import { Code, ConnectError } from "@connectrpc/connect";
import { arg } from "@politty/zod";
import { ExecutorTriggerType } from "@tailor-platform/tailor-proto/executor_resource_pb";
import { z } from "zod";
import { durationArg, parseDuration, workspaceArgs } from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { assertWritable } from "#/cli/args/readonly-guard";
import { CLIError } from "#/cli/errors/errors";
import { withCallSignal } from "#/cli/platform/call-signal";
import { getOrThrow } from "#/cli/platform/client";
import { cliDeps, type CliDeps, defaultCliDeps } from "#/cli/platform/deps";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger, styles } from "#/cli/ui/logger";
import { getExecutorWaitFailure, printDownstreamExecution, watchExecutorJobWith } from "./jobs";
import { executorTriggerTypeToString } from "./status";
import { renderExecutorJobWatch } from "./watch-progress";
import type { IncomingWebhookTrigger, ScheduleTriggerInput } from "#/types/executor.generated";
import type { JsonObject } from "@bufbuild/protobuf";

/**
 * Schema for JSON string validation (object only)
 * Transforms the string to a parsed object
 */
const jsonDataArg = z
  .string()
  .transform((val) => {
    try {
      return JSON.parse(val) as unknown;
    } catch {
      throw CLIError({
        code: "EXECUTOR_DATA_INVALID",
        message: `Invalid JSON data: ${val}. Please provide a valid JSON string.`,
        command: "executor trigger",
      });
    }
  })
  .refine((v): v is JsonObject => typeof v === "object" && v !== null && !Array.isArray(v), {
    error: "JSON data must be an object, not an array or primitive value",
  });

/**
 * Schema for header string validation (format: "Key: Value")
 * Transforms the string to an object with key and value properties
 */
const headerArg = z
  .string()
  .superRefine((val, ctx) => {
    if (!val.includes(":")) {
      ctx.addIssue({
        code: "custom",
        message: `Invalid header format: '${val}'. Expected format: 'Key: Value'`,
      });
    }
  })
  .transform((val) => {
    const colonIndex = val.indexOf(":");
    return {
      key: val.slice(0, colonIndex).trim(),
      value: val.slice(colonIndex + 1).trim(),
    };
  })
  .refine((h) => h.key.length > 0, {
    error: "Header name cannot be empty",
  });

type HeaderEntry = z.output<typeof headerArg>;

type TriggerHeaders = Record<string, string | string[]>;

function groupHeaders(entries: HeaderEntry[]): TriggerHeaders {
  const grouped = new Map<string, string | string[]>();
  for (const { key, value } of entries) {
    const name = key.toLowerCase();
    const current = grouped.get(name);
    grouped.set(name, current === undefined ? value : [...[current].flat(), value]);
  }
  return Object.fromEntries(grouped);
}

type ManualTrigger = IncomingWebhookTrigger | ScheduleTriggerInput;

type ManualTriggerExecutor<T extends ManualTrigger = ManualTrigger> = T extends ManualTrigger
  ? {
      name: string;
      trigger: T;
    }
  : never;

type TriggerExecutorBaseOptions<E extends ManualTriggerExecutor> = {
  executor: E;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  /**
   * Stops the call before it triggers the executor, rejecting with the signal's reason; once that
   * request is sent, the call finishes.
   */
  signal?: AbortSignal | undefined;
};

interface TriggerExecutorByNameOptions {
  executorName: string;
  payload?: JsonObject | undefined;
  headers?: TriggerHeaders | undefined;
  workspaceId?: string | undefined;
  profile?: string | undefined;
  signal?: AbortSignal | undefined;
}

export type TriggerExecutorTypedOptions<E extends ManualTriggerExecutor = ManualTriggerExecutor> =
  E extends ManualTriggerExecutor<IncomingWebhookTrigger>
    ? TriggerExecutorBaseOptions<E> & {
        /** JSON object the executor receives as `body`. */
        payload?: JsonObject | undefined;
        /**
         * Request headers the executor receives as `headers`, keyed by header name.
         * A value is a string, or a list of strings for a name sent on more than one line.
         * Unlike `--header`, names are sent as given, and two keys that differ only in letter case are rejected.
         */
        headers?: TriggerHeaders | undefined;
      }
    : TriggerExecutorBaseOptions<E> & { payload?: never | undefined; headers?: never | undefined };

export interface TriggerExecutorResult {
  jobId?: string | undefined;
}

async function triggerExecutorByName(
  deps: CliDeps,
  options: TriggerExecutorByNameOptions,
): Promise<TriggerExecutorResult> {
  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options.profile,
      workspaceId: options.workspaceId,
      call,
    });

    try {
      const response = await client.triggerExecutor({
        workspaceId,
        executorName: options.executorName,
        ...(options.payload !== undefined && { payload: options.payload }),
        ...(options.headers !== undefined && { headers: options.headers }),
      });

      return { jobId: response.jobId };
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.NotFound) {
        throw CLIError({
          code: "EXECUTOR_NOT_FOUND",
          message: `Executor '${options.executorName}' not found.`,
          cause: error,
        });
      }
      if (error instanceof ConnectError && error.code === Code.InvalidArgument) {
        throw CLIError({
          code: "EXECUTOR_ARGUMENT_INVALID",
          message: `Invalid argument: ${error.message}`,
          cause: error,
        });
      }
      throw error;
    }
  });
}

/**
 * Trigger an executor and return the job ID.
 * @param options - Options for triggering executor
 * @returns Result containing the job ID if available
 */
export async function triggerExecutor<E extends ManualTriggerExecutor>(
  options: TriggerExecutorTypedOptions<E>,
): Promise<TriggerExecutorResult> {
  return await triggerExecutorWith(defaultCliDeps, options);
}

/**
 * {@link triggerExecutor} with the given Platform access.
 * @param deps - Platform access
 * @param options - Options for triggering executor
 * @returns Result containing the job ID if available
 */
export async function triggerExecutorWith<E extends ManualTriggerExecutor>(
  deps: CliDeps,
  options: TriggerExecutorTypedOptions<E>,
): Promise<TriggerExecutorResult> {
  const webhookOnlyOptions = [
    options.payload !== undefined && "payload",
    options.headers !== undefined && "headers",
  ].filter((name) => name !== false);
  if (options.executor.trigger.kind !== "incomingWebhook" && webhookOnlyOptions.length > 0) {
    throw CLIError({
      code: "EXECUTOR_TRIGGER_UNSUPPORTED",
      message:
        `Executor '${options.executor.name}' has '${options.executor.trigger.kind}' trigger type. ` +
        `The ${webhookOnlyOptions.map((name) => `'${name}'`).join(" and ")} ${webhookOnlyOptions.length > 1 ? "options are" : "option is"} only available for 'incomingWebhook' trigger type.`,
    });
  }

  return await triggerExecutorByName(deps, {
    executorName: options.executor.name,
    payload: options.payload,
    headers: options.headers,
    workspaceId: options.workspaceId,
    profile: options.profile,
    signal: options.signal,
  });
}

export const triggerCommand = defineAppCommand({
  name: "trigger",
  description: "Trigger an executor manually.",
  notes: `Only executors with \`INCOMING_WEBHOOK\` or \`SCHEDULE\` trigger types can be triggered manually.
Executors with \`EVENT\` trigger types (such as \`recordCreated\`, \`recordUpdated\`, \`recordDeleted\`) cannot be triggered manually.

The \`--data\` and \`--header\` options are accepted only for \`INCOMING_WEBHOOK\` trigger type.

The executor receives the \`--data\` JSON as \`body\` and the \`--header\` values as \`headers\`, with no \`rawBody\`. Header names are lower-cased. A header given once reaches the executor as a string, and a header given more than once (names that differ only in letter case are the same header) as an array, as when a request sends it on more than one line. To test an executor that verifies a signature over \`rawBody\`, send the request to its webhook URL, which \`executor webhook list\` shows.

**Downstream Execution Tracking**

When using \`--wait\`, the CLI tracks not only the executor job but also any downstream executions:

- **Workflow targets**: Waits until the workflow execution succeeds, fails, is canceled, or one of its jobs reaches a wait point (WAITING). A job can reach one while the workflow status is another one, such as RUNNING while other parallel jobs still run. Shows real-time status changes and currently running job names during execution (same output as \`workflow start --wait\`).
- **Function targets**: Waits for the function execution to complete
- **Webhook/GraphQL targets**: Only waits for the executor job itself

The \`--logs\` option displays logs from the downstream execution when available.`,
  examples: [
    { cmd: "my-executor", desc: "Trigger an executor" },
    {
      cmd: 'my-executor -d \'{"message": "hello"}\'',
      desc: "Trigger with data",
    },
    {
      cmd: 'my-executor -d \'{"message": "hello"}\' -H "X-Custom: value" -H "Accept: application/json" -H "Accept: text/html"',
      desc: "Trigger with data and headers (a repeated name is delivered as an array)",
    },
    { cmd: "my-executor -W", desc: "Trigger and wait for completion" },
    { cmd: "my-executor -W -l", desc: "Trigger, wait, and show logs" },
  ],
  args: z.strictObject({
    ...workspaceArgs,
    "executor-name": arg(z.string(), {
      positional: true,
      description: "Executor name",
    }),
    data: arg(jsonDataArg.optional(), {
      alias: "d",
      description: "Request body (JSON string)",
    }),
    header: arg(headerArg.array().optional(), {
      alias: "H",
      overrideBuiltinAlias: true,
      description:
        "Request header (format: 'Key: Value', can be specified multiple times; a repeated name is delivered as an array)",
    }),
    wait: arg(z.boolean().default(false), {
      alias: "W",
      description:
        "Wait for job completion and downstream execution (workflow/function) if applicable",
    }),
    interval: arg(durationArg.default("3s"), {
      alias: "i",
      description: "Polling interval when using --wait (e.g., '3s', '500ms', '1m')",
    }),
    timeout: arg(durationArg.default("5m"), {
      alias: "t",
      description: "Maximum time to wait when using --wait (e.g., '30s', '5m')",
    }),
    logs: arg(z.boolean().default(false), {
      alias: "l",
      description: "Display function execution logs after completion (requires --wait)",
    }),
  }),
  run: async (args) => {
    const jsonOutput = logger.jsonMode;
    await assertWritable({ profile: args.profile });
    const deps = cliDeps(args);
    // Validate trigger type before processing
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });

    const executor = await getOrThrow(
      async () =>
        (await client.getExecutorExecutor({ workspaceId, name: args.executorName })).executor,
      {
        code: "EXECUTOR_NOT_FOUND",
        message: `Executor '${args.executorName}' not found.`,
        context: { executor: args.executorName },
      },
    );

    // EVENT trigger type cannot be triggered manually
    if (executor.triggerType === ExecutorTriggerType.EVENT) {
      throw CLIError({
        code: "EXECUTOR_TRIGGER_UNSUPPORTED",
        message:
          `Executor '${args.executorName}' has '${executorTriggerTypeToString(executor.triggerType)}' trigger type and cannot be triggered manually. ` +
          `Only executors with 'INCOMING_WEBHOOK' or 'SCHEDULE' triggers can be triggered manually.`,
      });
    }

    // SCHEDULE trigger type does not accept --data or --header options
    if (executor.triggerType === ExecutorTriggerType.SCHEDULE && (args.data || args.header)) {
      throw CLIError({
        code: "EXECUTOR_TRIGGER_OPTIONS_INVALID",
        message:
          `Executor '${args.executorName}' has 'SCHEDULE' trigger type. ` +
          `The --data and --header options are only available for 'INCOMING_WEBHOOK' trigger type.`,
        command: "executor trigger",
      });
    }

    const result = await triggerExecutorByName(deps, {
      executorName: args.executorName,
      payload: args.data,
      headers: args.header ? groupHeaders(args.header) : undefined,
      workspaceId: args["workspace-id"],
      profile: args.profile,
    });

    if (!result.jobId) {
      logger.success(`Executor '${args.executorName}' triggered successfully.`);
      if (args.wait) {
        logger.warn("Cannot watch: job ID not available. The API may need to be updated.");
      }
      return;
    }

    logger.success(
      `Executor '${args.executorName}' triggered successfully. Job ID: ${result.jobId}`,
    );

    if (args.wait) {
      const jobId = result.jobId;
      const watchResult = await renderExecutorJobWatch((onProgress) =>
        watchExecutorJobWith(deps, {
          executor: { name: args.executorName },
          jobId,
          workspaceId: args["workspace-id"],
          profile: args.profile,
          interval: parseDuration(args.interval),
          timeout: parseDuration(args.timeout),
          logs: args.logs,
          onProgress,
        }),
      );

      // Print result
      if (!jsonOutput) {
        logger.log(styles.bold(`\nTarget Type: ${watchResult.targetType}`));
        logger.log(`Job Status: ${watchResult.job.status}`);

        printDownstreamExecution(watchResult);
      } else {
        logger.out(watchResult);
      }
      const failure = getExecutorWaitFailure(watchResult);
      if (failure) {
        throw failure;
      }
    }
  },
});
