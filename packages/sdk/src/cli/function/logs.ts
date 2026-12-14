import * as path from "pathe";
import {
  downloadFunctionScript,
  scriptNameToRegistryName,
} from "#/cli/function/function-script-download";
import { formatErrorWithSourcemap } from "#/cli/function/stack-trace";
import { type OperatorClient } from "#/cli/platform/client";
import { logger, styles } from "#/cli/ui/logger";
import { isFunctionRunResourceName } from "#/cli/workflow/workflow-run-labels";
import type { FunctionExecution_Type } from "@tailor-platform/tailor-proto/function_resource_pb";

/** The name, message, and stack trace a function execution error is shown with. */
export interface FunctionExecutionErrorDisplay {
  name: string;
  message: string;
  stackTrace: string;
}

/**
 * Compose a V8-style error string from a FunctionErrorInfo so that it
 * can be parsed by `parseStackTrace`.
 *
 * `Error.prototype.stack` in V8 begins with `Name: message`, but the
 * platform may store only the frame lines; in that case prepend the
 * message line. When `stackTrace` is empty, return only `Name: message`.
 * Like `Error.prototype.toString`, the message line drops an empty name
 * or message, so a nameless error yields just its message.
 * @param error - Function error info from FunctionExecution
 * @returns Error string suitable for parseStackTrace
 */
export function composeExecutionErrorString(error: FunctionExecutionErrorDisplay): string {
  const { name, message, stackTrace } = error;
  const header = name && message ? `${name}: ${message}` : name || message;
  if (!stackTrace) return header;
  const firstLine = stackTrace.split("\n", 1)[0] ?? "";
  if (/^\s+at\s+/.test(firstLine)) {
    return `${header}\n${stackTrace}`;
  }
  return stackTrace;
}

/**
 * Plain-text fallback used when sourcemap mapping is unavailable.
 * Shows `Name: message` then the raw stack trace lines (dimmed).
 *
 * Uses `composeExecutionErrorString` to produce a canonical
 * `Name: message\n<frames>` string first, so the header is never
 * duplicated when `stackTrace` already begins with `Name: message`.
 * @param error - Function error info from FunctionExecution
 * @returns Formatted fallback string for display
 */
function formatExecutionErrorFallback(error: FunctionExecutionErrorDisplay): string {
  const composed = composeExecutionErrorString(error);
  const [headerLine = "", ...frameLines] = composed.split("\n");
  return [
    `  ${styles.error(headerLine)}`,
    ...frameLines.map((line) => `  ${styles.dim(line)}`),
  ].join("\n");
}

/**
 * Folder the `sources` of a script's bundle are relative to. A deployed bundle is relative to
 * rolldown's default output folder, `dist`, which is never created; the bundle `function run
 * --async` registers is relative to the project, as a synchronous run's is.
 * @param scriptName - Script name of the execution
 * @returns Absolute path of the folder
 */
export function bundleDirFor(scriptName: string): string {
  return isFunctionRunResourceName(scriptName) ? process.cwd() : path.join(process.cwd(), "dist");
}

/**
 * Format an execution error for display, applying sourcemap mapping
 * when bundled code is available.
 * @param error - Function error info from FunctionExecution
 * @param bundledCode - Downloaded bundled script content (may be null)
 * @param bundleDir - Folder the sources of the bundle are relative to (default: the `dist` folder of a deployed bundle)
 * @returns Formatted error string for display
 */
export function formatExecutionError(
  error: FunctionExecutionErrorDisplay,
  bundledCode: string | null,
  bundleDir: string = path.join(process.cwd(), "dist"),
): string {
  if (bundledCode && error.stackTrace) {
    const errorString = composeExecutionErrorString(error);
    const formatted = formatErrorWithSourcemap(errorString, bundledCode, bundleDir);
    if (formatted) return formatted;
  }
  return formatExecutionErrorFallback(error);
}

interface DownloadScriptForMappingOptions {
  client: OperatorClient;
  workspaceId: string;
  /** FunctionExecution.scriptName (not the function registry name) */
  scriptName: string;
  /**
   * FunctionExecution.type. Used as the discriminator for the registry
   * name translation.
   */
  executionType: FunctionExecution_Type;
  /**
   * FunctionExecution.contentHash. When non-empty, the registry
   * download is pinned to this exact bundle so the stack trace maps
   * against the code that actually ran, regardless of subsequent
   * redeploys. Empty values cannot be mapped safely.
   */
  executionContentHash: string;
}

/**
 * Download a deployed function script for sourcemap mapping. Logs a
 * debug message on failure but never throws. Error display falls back
 * to a plain-text format when the script cannot be retrieved.
 *
 * When `executionContentHash` is non-empty, the download is pinned to
 * that exact bundle so mapping stays correct across redeploys. When
 * empty, mapping is skipped because the exact bundle cannot be
 * identified.
 *
 * `FunctionExecution.scriptName` does not match the function registry
 * name directly; `scriptNameToRegistryName` translates between the two
 * formats.
 * @param options - Lookup options
 * @param options.client - Operator client instance
 * @param options.workspaceId - Workspace ID
 * @param options.scriptName - Script name (matches FunctionExecution.scriptName)
 * @param options.executionType - Execution type used to discriminate registry name translation
 * @param options.executionContentHash - Content hash of the bundle that ran; pins the download when non-empty
 * @returns Bundled script content, or null when unavailable
 */
export async function downloadScriptForMapping(
  options: DownloadScriptForMappingOptions,
): Promise<string | null> {
  const { client, workspaceId, scriptName, executionType, executionContentHash } = options;
  const registryName = scriptNameToRegistryName(scriptName, executionType);
  if (registryName == null) {
    logger.debug(
      `Script "${scriptName}" is not a deployed registry script (e.g. function run or seed); skipping sourcemap mapping.`,
    );
    return null;
  }

  if (executionContentHash === "") {
    logger.debug(
      `Function execution "${scriptName}" has no contentHash; skipping sourcemap mapping because the exact bundle cannot be identified.`,
    );
    return null;
  }

  const pinned = await downloadFunctionScript({
    client,
    workspaceId,
    name: registryName,
    contentHash: executionContentHash,
  });
  if (pinned == null) {
    logger.debug(
      `Could not download pinned script "${scriptName}" (registry: "${registryName}", contentHash: "${executionContentHash}") for stack trace mapping; showing raw stack trace.`,
    );
    return null;
  }
  return pinned.code;
}
