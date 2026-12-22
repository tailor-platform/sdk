import * as fs from "node:fs";
import * as path from "pathe";
import { resolveMachineUserInputSource, type MachineUserInputSource } from "#/cli/args/args";
import {
  configOf,
  machineUserAuths,
  machineUserConfig as machineUserConfigOf,
} from "#/cli/config/config-file";
import { loadConfigFile, type LoadedConfigFile } from "#/cli/config/config-loader";
import { CLIError } from "#/cli/errors/errors";
import { type GenerateUserTypesResult } from "#/cli/generate/type-generator";
import { withCallSignal } from "#/cli/platform/call-signal";
import { type OperatorClient } from "#/cli/platform/client";
import { loadMachineUserName } from "#/cli/platform/context";
import { type CliDeps } from "#/cli/platform/deps";
import { resolveMachineUser } from "#/cli/platform/machine-user";
import { loadOperatorWorkspaceContext } from "#/cli/platform/operator-context";
import { logger } from "#/cli/ui/logger";
import { KyselyGeneratorID } from "#/plugin/builtin/kysely-type/index";
import { resolvePluginConfig } from "#/plugin/get-plugin-config";
import { type ResolvedMachineUser } from "./bundle";
import {
  argFileNotFoundError,
  type ArgCommandName,
  type FunctionArg,
  type FunctionRunTarget,
  parseArgOption,
  readFunctionArgFile,
} from "./run-function";
import {
  SCRIPT_SNAPSHOT_FILE_NAME,
  loadScriptSchemaSnapshot,
  verifyScriptSchemaSnapshot,
} from "./script-scaffold";

export interface FunctionRunTargetOptions {
  /** The function file as the user gave it; also what the commands a message suggests name */
  file: string;
  /** Workflow job name for the deprecated `--name` */
  name?: string | undefined;
  /** Path of the config file; the default lookup when undefined */
  config?: string | undefined;
  /** Profile that selects the workspace */
  profile?: string | undefined;
  /** Workspace to run in */
  workspaceId?: string | undefined;
  /** Machine user name; the profile's default when undefined */
  machineUser?: string | undefined;
  /** Where `machineUser` came from; an option when undefined */
  machineUserSource?: MachineUserInputSource | undefined;
  /** Run a scaffolded script even when its schema snapshot no longer matches */
  allowSchemaDrift: boolean;
  /** Stops the call, rejecting with the signal's reason. */
  signal?: AbortSignal | undefined;
}

/**
 * What {@link resolveFunctionRunTarget} reports while it runs, discriminated by `type`:
 * - `schemaSnapshotCheckStarted`: a scaffolded script's schema snapshot is being checked for drift.
 * - `typeDefinitionsGenerated`: the check generated the user type definitions while loading the local tables.
 * - `schemaSnapshotCheckSkipped`: `allowSchemaDrift` skipped the check of a script that has a schema snapshot.
 */
export type FunctionRunTargetProgressEvent =
  | { type: "schemaSnapshotCheckStarted" }
  | { type: "typeDefinitionsGenerated"; typeDefinitions: GenerateUserTypesResult }
  | { type: "schemaSnapshotCheckSkipped" };

/** What only the `tailor function run` command passes to {@link resolveFunctionRunTarget}. */
export interface FunctionRunTargetHooks {
  /** Receives what the resolution does while it runs */
  report?: ((event: FunctionRunTargetProgressEvent) => void) | undefined;
  /** Build the rerun of the command that skips the schema snapshot check, from its context flags */
  allowSchemaDriftCommand?: ((contextFlags: readonly string[]) => string) | undefined;
}

/**
 * Check that the function file exists, load the config, resolve the workspace and the machine
 * user, check a scaffolded script's schema snapshot, and gather what a run of the function needs.
 * @param deps - Platform access
 * @param options - Function file and the options that select the workspace and machine user
 * @param hooks - What only the `tailor function run` command passes
 * @returns What `prepareFunction` and `executeFunction` take
 */
export async function resolveFunctionRunTarget(
  deps: CliDeps,
  options: FunctionRunTargetOptions,
  hooks: FunctionRunTargetHooks = {},
): Promise<FunctionRunTarget> {
  const filePath = path.resolve(options.file);
  if (!fs.existsSync(filePath)) {
    throw CLIError({ code: "FILE_NOT_FOUND", message: `File not found: ${filePath}` });
  }
  // 2. Load config (required)
  const loaded = await loadConfigFile(options.config);
  const config = configOf(loaded);
  const { plugins } = loaded;

  // 3. Resolve workspace and machine user info (needed before bundling)
  return await withCallSignal(options.signal, async (call) => {
    const { client, workspaceId } = await loadOperatorWorkspaceContext(deps, {
      profile: options.profile,
      workspaceId: options.workspaceId,
      call,
    });

    const { authNamespace, machineUser } = await resolveRunMachineUser({
      client,
      workspaceId,
      loaded,
      cliMachineUser: options.machineUser,
      cliMachineUserSource:
        options.machineUserSource ??
        resolveMachineUserInputSource(options.machineUser, [], { valueIsExplicit: true }),
      profile: options.profile,
    });

    // 4. Check a scaffolded script's schema snapshot
    if (!filePath.endsWith(".js")) {
      if (options.allowSchemaDrift) {
        if (fs.existsSync(path.join(path.dirname(filePath), SCRIPT_SNAPSHOT_FILE_NAME))) {
          hooks.report?.({ type: "schemaSnapshotCheckSkipped" });
        }
      } else {
        const sidecar = loadScriptSchemaSnapshot(filePath);
        if (sidecar) {
          hooks.report?.({ type: "schemaSnapshotCheckStarted" });
          await verifyScriptSchemaSnapshot({
            client,
            workspaceId,
            loaded,
            configArgValue: options.config,
            scriptArgValue: options.file,
            profileArgValue: options.profile,
            sidecar,
            onTypeDefinitions: (typeDefinitions) =>
              hooks.report?.({ type: "typeDefinitionsGenerated", typeDefinitions }),
            allowSchemaDriftCommand: hooks.allowSchemaDriftCommand,
          });
        }
      }
    }

    return {
      filePath,
      jobName: options.name,
      config,
      kyselyTemporal: resolvePluginConfig(plugins, KyselyGeneratorID)?.temporal ?? false,
      kyselyDecimal: resolvePluginConfig(plugins, KyselyGeneratorID)?.decimal ?? false,
      client,
      workspaceId,
      authNamespace,
      machineUser,
    };
  });
}

interface ArgOptions {
  /** `--arg` value */
  arg: string | undefined;
  /** `--arg-file` value */
  argFile: string | undefined;
  /** Whether `--watch` is set, which reads the argument file on every run instead */
  watch: boolean;
  /** Command the options belong to, named in the conflict error */
  command: ArgCommandName;
}

interface ResolvedArgOptions {
  /** Argument parsed from `--arg`, or from `--arg-file` outside watch mode */
  arg: FunctionArg | undefined;
  /** Absolute path of `--arg-file` */
  argFile: string | undefined;
}

/**
 * Validate `--arg` and `--arg-file` before anything contacts the Platform.
 * @param options - Raw option values
 * @returns The parsed argument and the argument file's absolute path
 */
export function resolveArgOptions(options: ArgOptions): ResolvedArgOptions {
  if (options.arg !== undefined && options.argFile !== undefined) {
    throw CLIError({
      code:
        options.command === "function run"
          ? "FUNCTION_RUN_OPTIONS_CONFLICT"
          : "WORKFLOW_RUN_OPTIONS_CONFLICT",
      message: "Options --arg and --arg-file are mutually exclusive.",
      suggestion: "Pass the argument with only one of them.",
      command: options.command,
    });
  }
  if (options.arg !== undefined) {
    return { arg: parseArgOption(options.arg, options.command), argFile: undefined };
  }
  if (options.argFile === undefined) {
    return { arg: undefined, argFile: undefined };
  }
  const argFile = path.resolve(options.argFile);
  if (!options.watch) {
    return { arg: readFunctionArgFile(argFile, options.command), argFile };
  }
  if (!fs.existsSync(argFile)) {
    throw argFileNotFoundError(argFile);
  }
  return { arg: undefined, argFile };
}

type ResolveRunMachineUserOptions = {
  client: OperatorClient;
  workspaceId: string;
  loaded: LoadedConfigFile;
  cliMachineUser: string | undefined;
  cliMachineUserSource: MachineUserInputSource | undefined;
  profile: string | undefined;
};

/** A machine user a function or workflow runs as, with its Auth service. */
export interface RunMachineUser {
  authNamespace: string;
  machineUser: ResolvedMachineUser;
}

function defaultMachineUser(loaded: LoadedConfigFile): string | undefined {
  const [only, ...others] = machineUserAuths(loaded);
  return only && others.length === 0 ? only.machineUsers?.[0] : undefined;
}

/**
 * Resolve the machine user a function or workflow runs as: the one given by `--machine-user`, the
 * environment, or the profile default, or else the first machine user of the config's only Auth
 * service. Its id comes from the Platform and its attributes from the config.
 * @param options - Machine user sources and the loaded config
 * @returns The machine user with its Auth service
 */
export async function resolveRunMachineUser(
  options: ResolveRunMachineUserOptions,
): Promise<RunMachineUser> {
  const { client, workspaceId, loaded, cliMachineUser, cliMachineUserSource, profile } = options;
  const value =
    (await loadMachineUserName({
      machineUser: cliMachineUser,
      machineUserSource: cliMachineUserSource,
      profile,
    })) ?? defaultMachineUser(loaded);
  if (!value) {
    const sources =
      "Provide `machineUser` / `--machine-user`, set TAILOR_PLATFORM_MACHINE_USER_NAME, or set a profile default with 'tailor profile update <profile> --machine-user <name>'";
    throw CLIError({
      code: "MACHINE_USER_REQUIRED",
      message: "Machine user is required.",
      suggestion:
        machineUserAuths(loaded).length > 1
          ? `${sources}: the config defines several Auth services, so none of their machine users runs by default.`
          : `${sources}, or ensure tailor.config.ts has machine users configured.`,
    });
  }
  const { namespace: authNamespace, machineUserName: name } = resolveMachineUser({
    value,
    auths: machineUserAuths(loaded),
  });

  let id = "00000000-0000-0000-0000-000000000000";
  try {
    const { machineUser } = await client.getAuthMachineUser({
      workspaceId,
      authNamespace,
      name,
    });
    if (machineUser?.id) {
      id = machineUser.id;
    }
  } catch {
    logger.debug(`Could not fetch machine user "${name}" from server, using nil UUID`);
  }

  const machineUserConfig = machineUserConfigOf(loaded, authNamespace, name);
  let attributes: Record<string, unknown> | null = null;
  let attributeList: unknown[] = [];
  if (machineUserConfig && typeof machineUserConfig === "object") {
    const cfg = machineUserConfig as {
      attributes?: Record<string, unknown> | undefined;
      attributeList?: unknown[] | undefined;
    };
    attributes = cfg.attributes ?? null;
    attributeList = cfg.attributeList ?? [];
  }

  return { authNamespace, machineUser: { name, id, attributes, attributeList } };
}
