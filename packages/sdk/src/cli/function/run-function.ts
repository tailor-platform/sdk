import * as fs from "node:fs";
import { create } from "@bufbuild/protobuf";
import { AuthInvokerSchema } from "@tailor-platform/tailor-proto/auth_resource_pb";
import * as path from "pathe";
import { bundleSettingsOf } from "#/cli/bundler/build-options";
import { CLIError } from "#/cli/errors/errors";
import { reportWarning } from "#/cli/errors/warnings";
import { functionEnv } from "#/cli/function/function-env";
import {
  executeScriptReportingStart,
  type ScriptExecutionResult,
} from "#/cli/function/script-executor";
import { formatErrorWithSourcemap } from "#/cli/function/stack-trace";
import { resolveResolverDefaultPermissionForFile } from "#/cli/services/resolver/default-permission";
import { logger, styles } from "#/cli/ui/logger";
import { bundleForRun, type ResolvedMachineUser } from "./bundle";
import { detectFunctionType } from "./detect";
import type { LoadedConfig, LoadedWorkspaceConfig } from "#/cli/config/config-loader";
import type { CLIErrorCode } from "#/cli/errors/codes";
import type { OperatorClient } from "#/cli/platform/client";
import type { Jsonifiable } from "type-fest";

/** The function `function run` executes and the context it runs in */
export interface FunctionRunTarget {
  /** Absolute path of the function file */
  filePath: string;
  /** Workflow job name to run */
  jobName: string | undefined;
  /** Loaded config of either kind */
  config: LoadedConfig | LoadedWorkspaceConfig;
  kyselyTemporal?: boolean | undefined;
  /** Whether `kyselyTypePlugin` is configured with `decimal: true`, which the bundled `getDB` follows */
  kyselyDecimal?: boolean | undefined;
  /** Operator client */
  client: OperatorClient;
  /** Workspace the function runs in */
  workspaceId: string;
  /** Auth namespace of the machine user */
  authNamespace: string;
  /** Machine user the function runs as */
  machineUser: ResolvedMachineUser;
}

/** An argument for the function and how the user gave it */
export interface FunctionArg {
  /** Parsed argument */
  value: Jsonifiable;
  /** `--arg`, or the argument file's path, for messages */
  label: string;
}

/** A function ready to execute */
export interface PreparedFunction {
  /** Name the script runs under */
  scriptName: string;
  /** Bundled script code */
  bundledCode: string;
  /** Detected function type; undefined for a pre-bundled `.js` file */
  functionType: string | undefined;
  /** Detected function name; undefined for a pre-bundled `.js` file */
  functionName: string | undefined;
  /** False for a resolver without an input schema */
  acceptsArg: boolean;
  /** Absolute paths of the project files the script was built from */
  sourceFiles: string[];
}

interface PrepareFunctionOptions {
  /** Function to prepare */
  target: FunctionRunTarget;
  /** Receives progress messages */
  progress: (message: string) => void;
}

interface ExecuteFunctionOptions {
  /** Function to execute */
  target: FunctionRunTarget;
  /** Prepared script */
  prepared: PreparedFunction;
  /** Argument passed to the function */
  arg: Jsonifiable | undefined;
  /** Called with the execution ID once the Platform accepts the script */
  onStart?: ((executionId: string) => void) | undefined;
  /** Stops starting or waiting for the script when it aborts, rejecting with its reason */
  signal: AbortSignal | undefined;
}

/**
 * Show a path relative to the working directory when it is inside it, absolute otherwise.
 * @param filePath - Absolute path
 * @returns Path to show the user
 */
export function displayPath(filePath: string): string {
  const relative = path.relative(process.cwd(), filePath);
  return relative.startsWith("..") ? filePath : relative;
}

const ARG_FLAG = "--arg";

/** Commands that take the argument options. */
export type ArgCommandName = "function run" | "workflow run";

const ARG_ERROR_CODES = {
  "function run": {
    invalid: "FUNCTION_ARG_INVALID",
    fileUnreadable: "FUNCTION_ARG_FILE_UNREADABLE",
  },
  "workflow run": {
    invalid: "WORKFLOW_RUN_ARG_INVALID",
    fileUnreadable: "WORKFLOW_RUN_ARG_FILE_UNREADABLE",
  },
} as const satisfies Record<ArgCommandName, Record<string, CLIErrorCode>>;

/**
 * Parse the JSON given with `--arg`.
 * @param text - JSON text
 * @param command - Command whose error guidance a failure carries
 * @returns Parsed argument
 */
export function parseArgOption(
  text: string,
  command: ArgCommandName = "function run",
): FunctionArg {
  return { value: parseArgJson(text, `Invalid ${ARG_FLAG} JSON`, command), label: ARG_FLAG };
}

function parseArgJson(text: string, failure: string, command: ArgCommandName): Jsonifiable {
  try {
    return JSON.parse(text) as Jsonifiable;
  } catch (error) {
    throw CLIError({
      code: ARG_ERROR_CODES[command].invalid,
      message: `${failure}: ${error instanceof Error ? error.message : error}`,
      command,
      cause: error,
    });
  }
}

/**
 * Create the error for an argument file that does not exist.
 * @param filePath - Absolute path of the argument file
 * @param cause - Error that revealed the file is missing
 * @returns CLI error to throw
 */
export function argFileNotFoundError(filePath: string, cause?: unknown): CLIError {
  return CLIError({
    code: "FILE_NOT_FOUND",
    message: `Argument file not found: ${filePath}`,
    cause,
  });
}

/**
 * Read and parse an argument file.
 * @param filePath - Absolute path of the argument file
 * @param command - Command whose error guidance a failure carries
 * @returns Parsed argument
 */
export function readFunctionArgFile(
  filePath: string,
  command: ArgCommandName = "function run",
): FunctionArg {
  const label = displayPath(filePath);
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf-8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw argFileNotFoundError(filePath, error);
    }
    throw CLIError({
      code: ARG_ERROR_CODES[command].fileUnreadable,
      message: `Cannot read argument file ${filePath}: ${error instanceof Error ? error.message : error}`,
      command,
      cause: error,
    });
  }
  return { value: parseArgJson(text, `Invalid JSON in ${label}`, command), label };
}

/**
 * Detect and bundle the function, or read a pre-bundled `.js` file as is.
 * @param options - Function to prepare and where progress goes
 * @returns The script to execute
 */
export async function prepareFunction(options: PrepareFunctionOptions): Promise<PreparedFunction> {
  const { target, progress } = options;
  const { filePath, config } = target;

  if (filePath.endsWith(".js")) {
    const scriptName = path.basename(filePath);
    progress(`Using pre-bundled script ${styles.bold(scriptName)}`);
    return {
      scriptName,
      bundledCode: fs.readFileSync(filePath, "utf-8"),
      functionType: undefined,
      functionName: undefined,
      acceptsArg: true,
      sourceFiles: [filePath],
    };
  }

  progress(`Detecting function type from ${styles.path(displayPath(filePath))}`);
  const detected = await detectFunctionType({
    filePath,
    jobName: target.jobName,
  });
  progress(`Detected: ${styles.bold(detected.type)} ${styles.info(`"${detected.name}"`)}`);

  progress("Bundling...");
  const bundleSettings = bundleSettingsOf(config);
  const { bundledCode, scriptName, sourceFiles } = await bundleForRun({
    ...bundleSettings,
    detected,
    sourceFile: filePath,
    defaultPermission:
      detected.type === "resolver"
        ? resolveResolverDefaultPermissionForFile({
            config: config.resolver,
            filePath,
            baseDir: bundleSettings.baseDir,
            configPath: config.path,
          })
        : undefined,
    env: functionEnv(config, detected.type, filePath),
    kyselyTemporal: target.kyselyTemporal ?? false,
    kyselyDecimal: target.kyselyDecimal ?? false,
    machineUser: target.machineUser,
    workspaceId: target.workspaceId,
  });
  progress(`Bundled as ${styles.bold(scriptName)}`);

  return {
    scriptName,
    bundledCode,
    functionType: detected.type,
    functionName: detected.name,
    acceptsArg: detected.type !== "resolver" || detected.hasInput === true,
    sourceFiles,
  };
}

/**
 * Decide the argument to send, warning when the function drops one the user gave.
 * @param prepared - Prepared script
 * @param arg - Argument the user gave
 * @returns The argument to send
 */
export function argumentToSend(
  prepared: PreparedFunction,
  arg: FunctionArg | undefined,
): Jsonifiable | undefined {
  if (!arg) return undefined;
  if (prepared.acceptsArg) return arg.value;
  reportWarning({
    type: "functionArgumentIgnored",
    message: `${arg.label} is ignored because this resolver has no input schema. Define "input" in your resolver to use ${arg.label}.`,
    context: prepared.functionName ? { functionName: prepared.functionName } : {},
  });
  return undefined;
}

/**
 * Execute a prepared script on the Platform and wait for it to finish.
 * @param options - Script, argument, and start callback
 * @returns Execution result
 */
export async function executeFunction(
  options: ExecuteFunctionOptions,
): Promise<ScriptExecutionResult> {
  const { target, prepared, arg, onStart, signal } = options;
  return await executeScriptReportingStart({
    client: target.client,
    workspaceId: target.workspaceId,
    name: prepared.scriptName,
    code: prepared.bundledCode,
    arg,
    invoker: create(AuthInvokerSchema, {
      namespace: target.authNamespace,
      machineUserName: target.machineUser.name,
    }),
    onStart,
    signal,
  });
}

/**
 * Warn that a workflow job runs alone, unless `--name` selected it and its deprecation warning
 * already named `workflow run`.
 * @param target - Function run target
 * @param prepared - Prepared script
 * @returns Whether the warning was printed
 */
export function warnStartedJobsSkipped(
  target: FunctionRunTarget,
  prepared: PreparedFunction,
): boolean {
  if (prepared.functionType !== "workflow-job" || target.jobName !== undefined) return false;
  reportWarning({
    type: "startedJobsNotRun",
    message: `Only the body of workflow job "${prepared.functionName}" runs, and the jobs it starts with \`.start()\` do not. Use \`tailor workflow run <file> --job <name>\` to run them too.`,
    context: prepared.functionName ? { job: prepared.functionName } : {},
  });
  return true;
}

/**
 * Build the JSON output record of an execution.
 * @param prepared - Prepared script
 * @param result - Execution result
 * @returns Record written with `--json`
 */
export function executionRecord(prepared: PreparedFunction, result: ScriptExecutionResult) {
  return {
    success: result.success,
    scriptName: prepared.scriptName,
    functionType: prepared.functionType,
    functionName: prepared.functionName,
    logs: result.logs,
    result: result.result,
    error: result.error,
  };
}

/**
 * Print the logs, result, and error of an execution.
 * @param prepared - Prepared script, whose code maps the error's stack back to the sources
 * @param result - Execution result
 */
export function printExecutionDetails(
  prepared: PreparedFunction,
  result: ScriptExecutionResult,
): void {
  if (result.logs.trim()) {
    logger.log(styles.bold("\nLogs:"));
    for (const line of result.logs.split("\n")) {
      logger.log(`  ${line}`);
    }
  }

  if (result.result && result.success) {
    logger.log(styles.bold("\nResult:"));
    try {
      const parsed = JSON.parse(result.result);
      logger.log(`  ${JSON.stringify(parsed, null, 2).split("\n").join("\n  ")}`);
    } catch {
      logger.log(`  ${result.result}`);
    }
  }

  if (result.error && !result.success) {
    logger.log(styles.bold("\nError:"));
    const formatted = formatErrorWithSourcemap(result.error, prepared.bundledCode, process.cwd());
    if (formatted) {
      logger.log(formatted);
    } else {
      logger.log(`  ${styles.error(result.error)}`);
    }
  }
}
