/**
 * Download a deployed function script from the function registry.
 *
 * Wraps the server-streaming `downloadFunctionRegistryScript` RPC and
 * concatenates content chunks into a single UTF-8 string.
 */

import { FunctionExecution_Type } from "@tailor-platform/tailor-proto/function_resource_pb";
import { type OperatorClient, retryStreamingRead } from "#/cli/platform/client";
import { logger } from "#/cli/ui/logger";
import { isFunctionRunResourceName } from "#/cli/workflow/workflow-run-labels";
import { omitUndefined } from "#/utils/omit-undefined";

/**
 * Translate a `FunctionExecution.scriptName` into the corresponding
 * function registry name used by `downloadFunctionRegistryScript`.
 *
 * The platform records executions under a script-name format that
 * differs from the registry name. The execution `type` is used as the
 * primary discriminator.
 *
 *   JOB:                        `<jobName>`                       -> `workflow--<jobName>`
 *   STANDARD resolver:          `<namespace>.<name>.body.js`      -> `resolver--<namespace>--<name>`
 *   STANDARD executor:          `<name>.operation.js`             -> `executor--<name>`
 *   STANDARD auth hook:         `<authName>.<hookPoint>.hook.js`  -> `auth-hook--<authName>--<hookPoint>`
 *
 * For older servers that leave `type` as `UNSPECIFIED`, the same
 * filename-suffix heuristic is applied, with a bare-name fallback to
 * `workflow--<name>` for backward compatibility. Returns `null` for
 * unrecognized formats (ad-hoc test-run scripts, seed scripts, etc.
 * that are not stored in the registry).
 * @param scriptName - The `scriptName` field from a `FunctionExecution`
 * @param executionType - The `type` field from a `FunctionExecution`
 * @returns The function registry name, or null when no mapping applies
 */
export function scriptNameToRegistryName(
  scriptName: string,
  executionType: FunctionExecution_Type,
): string | null {
  // JOB: scriptName IS the workflow job name.
  if (executionType === FunctionExecution_Type.JOB) {
    // A run registers its temporary function under the name it starts, without the prefix.
    return isFunctionRunResourceName(scriptName) ? scriptName : `workflow--${scriptName}`;
  }

  // Resolver: `<namespace>.<name>.body.js`
  // Use a non-greedy match for namespace so a name containing dots is
  // grouped into `name`, mirroring how resolvers are registered.
  const resolverMatch = /^([^.]+)\.(.+)\.body\.js$/.exec(scriptName);
  if (resolverMatch) {
    const [, namespace, name] = resolverMatch;
    return `resolver--${namespace}--${name}`;
  }

  // Executor: `<name>.operation.js`
  const executorMatch = /^(.+)\.operation\.js$/.exec(scriptName);
  if (executorMatch) {
    const [, name] = executorMatch;
    return `executor--${name}`;
  }

  // Auth hook: `<authName>.<hookPoint>.hook.js`
  const authHookMatch = /^([^.]+)\.([^.]+)\.hook\.js$/.exec(scriptName);
  if (authHookMatch) {
    const [, authName, hookPoint] = authHookMatch;
    return `auth-hook--${authName}--${hookPoint}`;
  }

  // Legacy (UNSPECIFIED) servers may not populate `type`. Fall back to
  // the historical bare-name heuristic: workflow job names contain no dots.
  if (executionType === FunctionExecution_Type.UNSPECIFIED && !scriptName.includes(".")) {
    return `workflow--${scriptName}`;
  }

  // Unknown format (ad-hoc test-run scripts, seed scripts, etc.) are
  // not in the registry; signal with null so the caller can fall back.
  return null;
}

/** Options for downloading a function registry script */
export interface DownloadFunctionScriptOptions {
  /** Operator client instance */
  client: OperatorClient;
  /** Workspace ID */
  workspaceId: string;
  /** Function registry name (translated from FunctionExecution.scriptName via scriptNameToRegistryName) */
  name: string;
  /** Optional content hash for a specific version (defaults to current version) */
  contentHash?: string | undefined;
}

/** A deployed function script */
export interface FunctionScript {
  /** Bundled script content, undefined when the stream carries none */
  content: Buffer | undefined;
  /** What the registry records about it, undefined when the stream carries none */
  record: { contentHash: string; description: string } | undefined;
}

/**
 * Read a deployed function script and its record.
 * @param options - Download options
 * @returns The script and its record
 */
export async function readFunctionScript(
  options: DownloadFunctionScriptOptions,
): Promise<FunctionScript> {
  const { client, workspaceId, name, contentHash } = options;
  const chunks: Uint8Array[] = [];
  let record: FunctionScript["record"];
  for await (const { payload } of client.downloadFunctionRegistryScript(
    omitUndefined({ workspaceId, name, contentHash }),
  )) {
    if (payload.case === "metadata") record = payload.value.function;
    else if (payload.case === "chunk") chunks.push(payload.value);
  }
  return { content: chunks.length > 0 ? Buffer.concat(chunks) : undefined, record };
}

/** Result of a successful function script download */
export interface DownloadedFunctionScript {
  /** Bundled script content as a UTF-8 string */
  code: string;
}

/**
 * Download a deployed function script.
 *
 * Returns the bundled script content. Returns null when the download
 * fails (script removed, network error, etc.) or when no content
 * chunks are received; errors are swallowed so callers can fall back
 * to a non-sourcemap display.
 * @param options - Download options
 * @returns Script content, or null on failure / empty response
 */
export async function downloadFunctionScript(
  options: DownloadFunctionScriptOptions,
): Promise<DownloadedFunctionScript | null> {
  try {
    const { content } = await retryStreamingRead(() => readFunctionScript(options));
    return content ? { code: content.toString("utf-8") } : null;
  } catch (error) {
    logger.debug(`Failed to download function script "${options.name}": ${error}`);
    return null;
  }
}
