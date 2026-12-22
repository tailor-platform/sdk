import * as path from "pathe";
import { resolveFunctionRunTarget, type FunctionRunTargetProgressEvent } from "#/cli/function/run";
import { defaultCliDeps } from "#/cli/platform/deps";
import type { FunctionRunWatch, FunctionRunWatchEvent } from "#/cli/function/watch";

/** **Beta:** This API may change in future releases. */
export interface RunFunctionWatchOptions {
  /** Path of the function file */
  file: string;
  /** Path of the JSON file holding the argument, read on every run */
  argFile: string;
  /** Receives what happens in the watch instead of it printing run lines */
  onEvent: (event: FunctionRunWatchEvent) => void;
  /** Run once as soon as the watch is set up; true when undefined, false waits for the first change */
  runOnStart?: boolean | undefined;
  /** Hold back file changes until the returned handle's `resume()` is called; false when undefined */
  startPaused?: boolean | undefined;
  /** Profile that selects the workspace */
  profile?: string | undefined;
  /** Workspace to run in */
  workspaceId?: string | undefined;
  /** Machine user name; the profile's default when undefined */
  machineUser?: string | undefined;
  /** Path of the config file; the default lookup when undefined */
  configPath?: string | undefined;
  /** Run a scaffolded script even when its schema snapshot no longer matches the tables; false when undefined */
  allowSchemaDrift?: boolean | undefined;
  /**
   * Closes the watch when it aborts, like the handle's `close()`. Aborted before the watch is set
   * up, the call rejects with its reason: at once while it waits for the Platform, and otherwise
   * once its current step, such as reading the config, ends.
   */
  signal?: AbortSignal | undefined;
}

/**
 * Run a function on the Platform now and again each time the function file, a project file it
 * imports, or the argument file changes, like `tailor function run --watch`. The watch reports
 * through `onEvent` and neither prints run lines nor handles termination signals, so a program
 * that hosts it decides how to stop it.
 *
 * **Beta:** This API may change in future releases.
 * @param options - Function file, argument file, workspace selection, and the event receiver
 * @returns Handle that stops the watch, with what checking a scaffolded script's schema snapshot did
 */
export async function runFunctionWatch(
  options: RunFunctionWatchOptions,
): Promise<FunctionRunWatch> {
  options.signal?.throwIfAborted();
  const checked: Pick<FunctionRunWatch, "typeDefinitions" | "schemaSnapshotCheckSkipped"> = {};
  const report = (event: FunctionRunTargetProgressEvent): void => {
    if (event.type === "typeDefinitionsGenerated") checked.typeDefinitions = event.typeDefinitions;
    if (event.type === "schemaSnapshotCheckSkipped") checked.schemaSnapshotCheckSkipped = true;
  };
  const target = await resolveFunctionRunTarget(
    defaultCliDeps,
    {
      file: options.file,
      config: options.configPath,
      profile: options.profile,
      workspaceId: options.workspaceId,
      machineUser: options.machineUser,
      allowSchemaDrift: options.allowSchemaDrift ?? false,
      signal: options.signal,
    },
    { report },
  );
  options.signal?.throwIfAborted();
  const { startFunctionRunWatch } = await import("#/cli/function/watch");
  const watch = await startFunctionRunWatch({
    target,
    argFile: path.resolve(options.argFile),
    initialArg: undefined,
    onEvent: options.onEvent,
    runOnStart: options.runOnStart,
    startPaused: options.startPaused,
    handleSignals: false,
    signal: options.signal,
  });
  return { ...watch, ...checked };
}
