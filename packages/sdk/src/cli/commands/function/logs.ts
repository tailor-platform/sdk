import { timestampDate } from "@bufbuild/protobuf/wkt";
import { arg } from "@politty/zod";
import {
  FunctionErrorKind,
  type FunctionExecution,
  type FunctionExecution_Status,
  FunctionExecution_Type,
  type FunctionExecutionSummary,
  type FunctionLogEntry,
  FunctionLogSeverity,
} from "@tailor-platform/tailor-proto/function_resource_pb";
import { z } from "zod";
import {
  durationArg,
  pagedLogArgs,
  parseDuration,
  toPageDirection,
  workspaceArgs,
} from "#/cli/args/args";
import { defineAppCommand } from "#/cli/args/command";
import { CLIError } from "#/cli/errors/errors";
import {
  colorizeFunctionExecutionStatus,
  formatFunctionLogLines,
  functionExecutionStatusToString,
  type FunctionLogEntryInfo,
  isFunctionExecutionTerminalStatus,
  toFunctionLogEntryInfo,
  joinFunctionLogMessages,
} from "#/cli/function/function-execution";
import {
  bundleDirFor,
  formatExecutionError,
  downloadScriptForMapping,
  type FunctionExecutionErrorDisplay,
} from "#/cli/function/logs";
import { fetchPaged, getOrThrow, type OperatorClient } from "#/cli/platform/client";
import { cliDeps } from "#/cli/platform/deps";
import { fetchWithinLimit, reportTruncation } from "#/cli/platform/limit";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { pollUntil } from "#/cli/platform/poll-until";
import { protoEnumName } from "#/cli/platform/proto-enum";
import { MAX_DEADLINE_DELAY_MS } from "#/cli/platform/read-within-deadline";
import { formatWaitError } from "#/cli/platform/wait-error";
import { formatKeyValueTable } from "#/cli/ui/format";
import { logger, styles } from "#/cli/ui/logger";
import { omitUndefined } from "#/utils/omit-undefined";

// console.log is recorded as LOG, which ranks with debug as it does in the Platform's telemetry.
const SEVERITY_FLAG = {
  debug: FunctionLogSeverity.LOG,
  info: FunctionLogSeverity.INFO,
  warning: FunctionLogSeverity.WARNING,
  error: FunctionLogSeverity.ERROR,
} as const;

const severityNames = Object.keys(SEVERITY_FLAG) as [keyof typeof SEVERITY_FLAG];

interface FunctionExecutionListInfo {
  id: string;
  scriptName: string;
  status: string;
  type: string;
  startedAt: Date | null;
  finishedAt: Date | null;
  errorKind: string;
  errorName: string | null;
  errorMessage: string | null;
  hasPlatformLogs: boolean;
}

interface FunctionExecutionDetailInfo extends FunctionExecutionListInfo {
  logs: string;
  logEntries: FunctionLogEntryInfo[];
  result: string;
  error: FunctionExecutionErrorDisplay | null;
}

/**
 * Convert function execution type enum to string.
 * @param type - Function execution type enum value
 * @returns Type string representation
 */
function functionExecutionTypeToString(type: FunctionExecution_Type): string {
  return protoEnumName(FunctionExecution_Type, type) ?? "UNSPECIFIED";
}

/**
 * Convert function error kind enum to string.
 * @param kind - Function error kind enum value
 * @returns Error kind string representation
 */
function functionErrorKindToString(kind: FunctionErrorKind): string {
  return protoEnumName(FunctionErrorKind, kind) ?? "UNSPECIFIED";
}

/**
 * Transform a listed or fetched function execution to FunctionExecutionListInfo for list display.
 * @param execution - FunctionExecutionSummary or FunctionExecution from proto
 * @returns Function execution list info
 */
function toFunctionExecutionListInfo(
  execution: FunctionExecutionSummary | FunctionExecution,
): FunctionExecutionListInfo {
  return {
    id: execution.id,
    scriptName: execution.scriptName,
    status: functionExecutionStatusToString(execution.status),
    type: functionExecutionTypeToString(execution.type),
    startedAt: execution.startedAt ? timestampDate(execution.startedAt) : null,
    finishedAt: execution.finishedAt ? timestampDate(execution.finishedAt) : null,
    errorKind: functionErrorKindToString(execution.errorKind),
    errorName: execution.error?.name || null,
    errorMessage: execution.error?.message || null,
    hasPlatformLogs: execution.hasPlatformLogs,
  };
}

function entriesAtLeast(
  logEntries: FunctionLogEntry[],
  minSeverity: FunctionLogSeverity | undefined,
): FunctionLogEntry[] {
  return minSeverity === undefined
    ? logEntries
    : logEntries.filter((entry) => entry.severity >= minSeverity);
}

/**
 * Transform FunctionExecution to FunctionExecutionDetailInfo for detail display.
 * @param execution - FunctionExecution from proto
 * @param minSeverity - Lowest severity to keep; every entry when omitted
 * @returns Function execution detail info
 */
function toFunctionExecutionDetailInfo(
  execution: FunctionExecution,
  minSeverity: FunctionLogSeverity | undefined,
): FunctionExecutionDetailInfo {
  const logEntries = entriesAtLeast(execution.logEntries, minSeverity);
  return {
    ...toFunctionExecutionListInfo(execution),
    logs: joinFunctionLogMessages(logEntries),
    logEntries: logEntries.map(toFunctionLogEntryInfo),
    result: execution.result,
    error: execution.error
      ? {
          name: execution.error.name,
          message: execution.error.message,
          stackTrace: execution.error.stackTrace,
        }
      : null,
  };
}

const formatDate = (date: Date | null): string => (date ? date.toISOString() : "N/A");

/**
 * Print the execution summary table.
 * @param info - Function execution list info
 */
function printFunctionExecutionSummary(info: FunctionExecutionListInfo): void {
  const summaryData: [string, string][] = [
    ["id", info.id],
    ["scriptName", info.scriptName],
    ["status", info.status],
    ["type", info.type],
    ["startedAt", formatDate(info.startedAt)],
    ["finishedAt", formatDate(info.finishedAt)],
    ["errorKind", info.errorKind],
  ];
  logger.out(formatKeyValueTable(summaryData));
}

/**
 * Print the logs section.
 * @param detail - Function execution detail info
 */
function printFunctionExecutionLogs(detail: FunctionExecutionDetailInfo): void {
  const lines = formatFunctionLogLines(detail.logEntries);
  if (lines.length === 0) return;
  logger.log(styles.bold("\nLogs:"));
  for (const line of lines) {
    logger.log(`  ${line}`);
  }
}

interface PrintFunctionExecutionOutcomeOptions {
  detail: FunctionExecutionDetailInfo;
  /** Bundled script content for sourcemap-based stack trace mapping (optional) */
  bundledCode?: string | null | undefined;
}

/**
 * Print the result and error sections.
 * @param options - Print options
 * @param options.detail - Function execution detail info
 * @param options.bundledCode - Downloaded bundled script content (used for sourcemap mapping)
 */
function printFunctionExecutionOutcome(options: PrintFunctionExecutionOutcomeOptions): void {
  const { detail, bundledCode } = options;

  if (detail.result) {
    logger.log(styles.bold("\nResult:"));
    try {
      const parsed = JSON.parse(detail.result);
      logger.log(`  ${JSON.stringify(parsed, null, 2).split("\n").join("\n  ")}`);
    } catch {
      logger.log(`  ${detail.result}`);
    }
  }

  if (detail.error) {
    logger.log(styles.bold("\nError:"));
    logger.log(
      formatExecutionError(detail.error, bundledCode ?? null, bundleDirFor(detail.scriptName)),
    );
  }
}

interface FetchFunctionExecutionOptions {
  client: OperatorClient;
  workspaceId: string;
  executionId: string;
  /** Aborts the request, e.g. when a follow deadline passes mid-request */
  signal?: AbortSignal | undefined;
}

async function fetchFunctionExecution(
  options: FetchFunctionExecutionOptions,
): Promise<FunctionExecution> {
  return await getOrThrow(
    async () =>
      (
        await options.client.getFunctionExecution(
          { workspaceId: options.workspaceId, executionId: options.executionId },
          omitUndefined({ signal: options.signal }),
        )
      ).execution,
    {
      code: "FUNCTION_EXECUTION_NOT_FOUND",
      message: `Function execution '${options.executionId}' not found.`,
      context: { executionId: options.executionId },
    },
  );
}

interface FollowFunctionExecutionOptions extends FetchFunctionExecutionOptions {
  /** Polling interval in milliseconds */
  interval: number;
  /** Maximum time to keep polling in milliseconds; unbounded when omitted */
  timeout?: number | undefined;
  /** Print the summary, new log entries, and status changes as they arrive */
  showProgress: boolean;
  /** Lowest severity of the log entries to print; every entry when omitted */
  minSeverity?: FunctionLogSeverity | undefined;
}

interface FollowFunctionExecutionResult {
  execution: FunctionExecution;
  /** Number of log entries already handled while following, including those below the severity */
  handledEntries: number;
  /** Whether at least one poll was needed before the execution completed */
  followed: boolean;
}

/**
 * Poll a function execution until it reaches a terminal status, printing
 * newly arrived log entries on each poll. Log entries are cumulative, so
 * entries past the count already handled are the new ones.
 * @param options - Follow options
 * @returns Final execution and how many entries were handled
 */
async function followFunctionExecution(
  options: FollowFunctionExecutionOptions,
): Promise<FollowFunctionExecutionResult> {
  const { interval, timeout, showProgress, minSeverity } = options;
  const deadline = timeout === undefined ? undefined : Date.now() + timeout;
  let handledEntries = 0;
  let printedHeading = false;
  let lastStatus: FunctionExecution_Status | undefined;

  return await pollUntil<FollowFunctionExecutionResult>({
    pollInterval: interval,
    deadline,
    read: async (signal) => {
      const execution = await fetchFunctionExecution({ ...options, signal });

      if (showProgress) {
        if (lastStatus === undefined) {
          printFunctionExecutionSummary(toFunctionExecutionListInfo(execution));
          if (!isFunctionExecutionTerminalStatus(execution.status)) {
            logger.info("Following log entries until the execution completes (Ctrl+C to stop)", {
              mode: "stream",
            });
          }
        }
        if (execution.logEntries.length > handledEntries) {
          const lines = formatFunctionLogLines(
            entriesAtLeast(execution.logEntries.slice(handledEntries), minSeverity).map(
              toFunctionLogEntryInfo,
            ),
          );
          if (!printedHeading && lines.length > 0) {
            logger.log(styles.bold("\nLogs:"));
            printedHeading = true;
          }
          for (const line of lines) {
            logger.log(`  ${line}`);
          }
          handledEntries = execution.logEntries.length;
        }
        if (lastStatus !== undefined && execution.status !== lastStatus) {
          const status = colorizeFunctionExecutionStatus(
            functionExecutionStatusToString(execution.status),
          );
          logger.info(`Status: ${status}`, { mode: "stream" });
        }
      }
      const followed = lastStatus !== undefined;
      lastStatus = execution.status;
      return isFunctionExecutionTerminalStatus(execution.status)
        ? { execution, handledEntries, followed }
        : undefined;
    },
    onRetry: (error) => {
      logger.warn(`Retrying function execution poll: ${formatWaitError(error)}`, {
        mode: "stream",
      });
    },
    onTimeout: () => {
      const lastStatusText =
        lastStatus === undefined ? "unknown" : functionExecutionStatusToString(lastStatus);
      throw CLIError({
        code: "FUNCTION_EXECUTION_TIMEOUT",
        message: `Timed out waiting for function execution '${options.executionId}' to complete. Last status: ${lastStatusText}.`,
      });
    },
    onError: (error) => {
      throw error;
    },
  });
}

export const logsCommand = defineAppCommand({
  name: "logs",
  description: "List or get function execution logs.",
  notes: `Each execution includes \`errorKind\`, which tells you where a failure came from: \`USER_RUNTIME\` (your code threw while running, or exceeded its time, memory, or CPU limit), \`USER_NON_RUNTIME\` (your script failed while loading, before your function was called, such as when its top-level code threw), \`PLATFORM\` (a failure on the Platform side, or the Platform aborting the run because of its own deadline or cancellation), \`NONE\` (no error), or \`UNSPECIFIED\` (not recorded, or a kind this CLI version does not recognize). A workflow job waiting on another job also reports \`USER_NON_RUNTIME\` when that job fails or is canceled. \`errorName\` and \`errorMessage\` hold the error's name and message, or \`null\` when none was recorded. The list table omits \`errorMessage\`; use \`--json\` or the execution details to read it.

Each execution also includes \`hasPlatformLogs\`, which is \`true\` when the Platform added log lines of its own to the execution. The flag is best-effort: \`false\` does not guarantee there are none, so read the \`logEntries\` of the execution details to be sure. The list table shows a \`hasPlatformLogs\` column, marking flagged executions with \`yes\`, only when at least one listed execution is flagged.

Execution details include \`logEntries\`, the structured log lines (message, severity, timestamp, source) recorded while the function ran. They are available while the execution is still running. \`source\` is \`USER\` for your function's own output, \`PLATFORM\` for a line the Platform added, or \`UNSPECIFIED\` (not recorded, or a source this CLI version does not recognize); the human-readable output marks Platform lines with \`[PLATFORM]\`. The \`logs\` string joins their messages with newlines.

Use \`--follow\` to keep polling a running execution and print new log entries as they arrive until it completes. Polling continues while the execution is suspended at a wait point, and indefinitely unless \`--timeout\` is set. With \`--json\`, \`--follow\` waits for completion and then emits the final execution details once.

Use \`--severity\` to show only the log entries at that level or higher when viewing a specific execution. \`console.log\` lines (severity \`LOG\`) rank with \`debug\`, so \`--severity info\` hides them. An entry with no recorded severity matches no level. A severity newer than this CLI version knows is compared by its rank and shown as \`UNSPECIFIED\`. The level applies to \`logEntries\` and \`logs\` with \`--json\` too.

When viewing a specific execution that failed, the command displays error details with the stack trace mapped back to your original source files (clickable file links and code snippets, matching \`function run\` output).

Stack traces are mapped only when the execution includes a content hash for the exact build that ran. If the content hash is missing or the build is no longer available, the command falls back to a plain-text error display.`,
  examples: [
    {
      cmd: "",
      desc: "List all function execution logs",
    },
    {
      cmd: "<execution-id>",
      desc: "Get execution details with logs",
    },
    {
      cmd: "--json",
      desc: "Output as JSON",
    },
    {
      cmd: "<execution-id> --json",
      desc: "Get execution details as JSON",
    },
    {
      cmd: "<execution-id> --follow",
      desc: "Stream log entries of a running execution until it completes",
    },
    {
      cmd: "<execution-id> --severity warning",
      desc: "Show only warnings and errors",
    },
  ],
  args: z.strictObject({
    ...workspaceArgs,
    ...pagedLogArgs,
    "execution-id": arg(z.string().optional(), {
      positional: true,
      description: "Execution ID (if provided, shows details with logs)",
    }),
    severity: arg(z.enum(severityNames).optional(), {
      description: `Only log entries at this level or higher (${severityNames.join(", ")}; detail mode only)`,
    }),
    follow: arg(z.boolean().default(false), {
      alias: "f",
      description:
        "Keep polling a running execution and print new log entries as they arrive (detail mode only)",
    }),
    interval: arg(durationArg.default("3s"), {
      alias: "i",
      description: "Polling interval for --follow (e.g., '3s', '500ms', '1m')",
    }),
    timeout: arg(durationArg.optional(), {
      alias: "t",
      description: "Maximum time to keep following (e.g., '30s', '10m'); unbounded by default",
    }),
  }),
  run: async (args) => {
    if (args.follow && !args.executionId) {
      throw CLIError({
        code: "FUNCTION_LOGS_OPTIONS_INVALID",
        message: "--follow requires an execution ID.",
        command: "function logs",
      });
    }
    if (args.severity && !args.executionId) {
      throw CLIError({
        code: "FUNCTION_LOGS_OPTIONS_INVALID",
        message: "--severity requires an execution ID.",
        command: "function logs",
      });
    }
    const minSeverity = args.severity ? SEVERITY_FLAG[args.severity] : undefined;
    const timeout = args.timeout === undefined ? undefined : parseDuration(args.timeout);
    if (args.follow && timeout !== undefined && timeout > MAX_DEADLINE_DELAY_MS) {
      throw CLIError({
        code: "FUNCTION_LOGS_OPTIONS_INVALID",
        message: `--timeout must not exceed ${MAX_DEADLINE_DELAY_MS} ms (about 24 days).`,
        suggestion: "Use a shorter --timeout, or omit it to follow without a limit.",
        command: "function logs",
      });
    }

    const { client, workspaceId } = await loadOperatorWorkspaceContext(cliDeps(args), {
      profile: args.profile,
      workspaceId: args["workspace-id"],
    });

    if (args.executionId) {
      const jsonOutput = logger.jsonMode;
      const fetchOptions = { client, workspaceId, executionId: args.executionId };
      const { execution, handledEntries, followed } = args.follow
        ? await followFunctionExecution({
            ...fetchOptions,
            interval: parseDuration(args.interval),
            timeout,
            showProgress: !jsonOutput,
            minSeverity,
          })
        : {
            execution: await fetchFunctionExecution(fetchOptions),
            handledEntries: 0,
            followed: false,
          };

      const detail = toFunctionExecutionDetailInfo(execution, minSeverity);

      if (jsonOutput) {
        logger.out(detail);
        return;
      }

      if (!args.follow || followed) {
        printFunctionExecutionSummary(detail);
      }
      if (handledEntries === 0) {
        printFunctionExecutionLogs(detail);
      }
      // Download the deployed script when an error is present so the
      // stack trace can be mapped back to original sources via the
      // inline sourcemap. Failure (script removed, no permission, etc.)
      // is non-fatal; we fall back to a plain-text error display.
      const bundledCode = detail.error
        ? await downloadScriptForMapping({
            client,
            workspaceId,
            scriptName: detail.scriptName,
            executionType: execution.type,
            executionContentHash: execution.contentHash,
          })
        : null;
      printFunctionExecutionOutcome({ detail, bundledCode });
    } else {
      const pageDirection = toPageDirection(args.order);
      const listed = await fetchWithinLimit(args.limit, (limit) =>
        fetchPaged(
          async (pageToken, pageSize) => {
            const { executions, nextPageToken } = await client.listFunctionExecutions(
              omitUndefined({
                workspaceId,
                pageToken,
                pageSize,
                pageDirection,
              }),
            );
            return [executions, nextPageToken];
          },
          { limit },
        ),
      );

      const logs = listed.items.map(toFunctionExecutionListInfo);

      if (logs.length === 0 && !logger.jsonMode) {
        logger.info("No function execution logs found.");
        return;
      }
      // The flag is best-effort, so an unflagged row stays blank rather than claiming there are none.
      const hasPlatformLogsTransformer = logs.some((log) => log.hasPlatformLogs)
        ? (value: unknown) => (value ? "yes" : "")
        : null;
      logger.out(logs, {
        display: { errorMessage: null, hasPlatformLogs: hasPlatformLogsTransformer },
      });
      await reportTruncation(listed, args.limit);
    }
  },
});
