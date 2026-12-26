import * as fs from "node:fs";
import { parseEnv } from "node:util";
import { arg, extractFields, extractGlobalArgs, parseArgv, type ArgSource } from "@politty/zod";
import { PageDirection } from "@tailor-platform/tailor-proto/resource_pb";
import * as path from "pathe";
import { z } from "zod";
import { withErrorDiagnostics } from "#/cli/errors/error-diagnostics";
import { CLIError } from "#/cli/errors/errors";
import { jsonDefaultAgent, logger, type JsonModeSource } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import { readRawEnv, readStringEnv } from "./env-vars";

type ArgsShape = Record<string, z.ZodType>;
export type MachineUserInputSource = "option" | "env";
type ResolveMachineUserInputSourceOptions = {
  valueIsExplicit?: boolean | undefined;
};

// ============================================================================
// Validators
// ============================================================================

const durationUnits = ["ms", "s", "m"] as const;
type DurationUnit = (typeof durationUnits)[number];

const unitToMs: Record<DurationUnit, number> = {
  ms: 1,
  s: 1000,
  m: 60 * 1000,
};

const durationPattern = /^(\d+)(ms|s|m)$/;

/**
 * Schema for duration string validation (e.g., "3s", "500ms", "1m")
 * Only validates format; use parseDuration() to convert to milliseconds
 */
export const durationArg = z
  .string()
  .refine((val) => durationPattern.test(val), {
    error: "Invalid duration format. Expected format: '3s', '500ms', '1m'",
  })
  .refine(
    (val) => {
      const match = val.match(durationPattern);
      if (!match) return false;
      const digits = match[1];
      return digits !== undefined && parseInt(digits, 10) > 0;
    },
    { error: "Duration must be greater than 0" },
  );

/**
 * Schema for how long to wait, where 0 means not at all. An empty value, as an unset variable of a
 * CI step gives, counts as 0.
 */
export const waitDurationArg = z.string().refine((val) => !val || durationPattern.test(val), {
  error: "Invalid duration format. Expected format: '0s', '500ms', '30s', '5m'",
});

/**
 * Parse a validated duration string into milliseconds
 * @param duration - Duration string (e.g., "3s", "500ms", "1m")
 * @returns Duration in milliseconds
 */
export function parseDuration(duration: string): number {
  const match = assertDefined(
    duration.match(durationPattern),
    `invalid duration format: ${duration}`,
  );
  const value = parseInt(assertDefined(match[1], "duration digits group missing"), 10);
  const unit = assertDefined(match[2], "duration unit group missing") as DurationUnit;
  return value * unitToMs[unit];
}

/**
 * Write milliseconds as a duration string that {@link parseDuration} reads.
 * @param ms - Whole milliseconds
 * @returns The duration in the largest unit that divides it
 */
export function formatDuration(ms: number): string {
  const unit = durationUnits.findLast((candidate) => ms % unitToMs[candidate] === 0) ?? "ms";
  return `${ms / unitToMs[unit]}${unit}`;
}

/**
 * Schema for positive integer validation (from string input)
 * Transforms the string to a number
 */
export const positiveIntArg = z.coerce.number().int().positive();

/**
 * Schema for non-negative integer validation (from string input).
 * Accepts 0 (used for `--limit 0` to disable the limit).
 */
export const nonNegativeIntArg = z.coerce.number().int().nonnegative();

/**
 * Schema for sort order (`asc` or `desc`).
 */
export const orderArg = z.enum(["asc", "desc"]);

export type Order = z.infer<typeof orderArg>;

/**
 * Translate a CLI `--order` value into the proto `PageDirection` enum.
 * Returns `undefined` when the user did not specify an order so that
 * callers can omit the field and fall back to the server default.
 * @param order - Order string from CLI args (`"asc"` | `"desc"` | undefined)
 * @returns PageDirection, or undefined when `order` is undefined
 */
export function toPageDirection(order: Order | undefined): PageDirection | undefined {
  if (order === undefined) return undefined;
  return order === "asc" ? PageDirection.ASC : PageDirection.DESC;
}

/**
 * Drop the arguments after `--`, which belong to the invoked program.
 * @param argv - Raw CLI argv, excluding the executable and script path
 * @returns The tokens the CLI itself parses as options
 */
function optionTokens(argv: readonly string[]): readonly string[] {
  const separator = argv.indexOf("--");
  return separator === -1 ? argv : argv.slice(0, separator);
}

function hasMachineUserFlag(argv: readonly string[]): boolean {
  return optionTokens(argv).some(
    (token) =>
      token === "-m" ||
      token.startsWith("-m=") ||
      token === "--machine-user" ||
      token.startsWith("--machine-user=") ||
      token === "--machineUser" ||
      token.startsWith("--machineUser=") ||
      token === "--machineuser" ||
      token.startsWith("--machineuser="),
  );
}

/**
 * Resolve whether a parsed machine user value came from an explicit CLI option or env fallback.
 * @param machineUser - Parsed machine user value
 * @param argv - Raw CLI argv, excluding the executable and script path
 * @param options - Source resolution options
 * @returns Machine user input source, or undefined when no value was parsed
 */
export function resolveMachineUserInputSource(
  machineUser: string | undefined,
  argv: readonly string[] = process.argv.slice(2),
  options: ResolveMachineUserInputSourceOptions = {},
): MachineUserInputSource | undefined {
  if (machineUser === undefined) return undefined;
  if (options.valueIsExplicit) return "option";
  if (hasMachineUserFlag(argv)) return "option";
  return readStringEnv("TAILOR_PLATFORM_MACHINE_USER_NAME") === machineUser ? "env" : "option";
}

// ============================================================================
// Env File Helpers
// ============================================================================

const envFileOfWorkspaceId = new Map<string, string>();

/**
 * Find the env file that holds a value of `TAILOR_PLATFORM_WORKSPACE_ID`.
 * @param workspaceId - The variable's value
 * @returns Absolute path of the loaded env file with that value, or undefined when none has it
 */
export function findWorkspaceIdEnvFile(workspaceId: string): string | undefined {
  return envFileOfWorkspaceId.get(workspaceId);
}

/** An env file path, or several, as `loadEnvFiles()` takes them. */
export type EnvFileArg = string | string[] | undefined;

/**
 * Load env files from parsed arguments.
 * Processes --env-file first, then --env-file-if-exists.
 *
 * Follows Node.js --env-file behavior:
 * - Variables already set in the environment are NOT overwritten
 * - Variables from later files override those from earlier files
 * @param envFiles - Required env file path(s) that must exist
 * @param envFilesIfExists - Optional env file path(s) that are loaded if they exist
 */
export function loadEnvFiles(envFiles: EnvFileArg, envFilesIfExists: EnvFileArg): void {
  // Snapshot of originally set environment variables (before loading any files)
  const originalEnvKeys = new Set(Object.keys(process.env));

  const load = (files: EnvFileArg, required: boolean) => {
    for (const file of [files ?? []].flat()) {
      const envPath = path.resolve(process.cwd(), file);
      if (!fs.existsSync(envPath)) {
        if (required) {
          throw CLIError({
            code: "INVALID_ARGUMENTS",
            message: `Environment file not found: ${envPath}`,
            suggestion:
              "Check the --env-file path, or use --env-file-if-exists for a file that may be absent.",
            context: { file: envPath },
          });
        }
        continue;
      }
      const content = fs.readFileSync(envPath, "utf-8");
      const parsed = parseEnv(content);
      const { TAILOR_PLATFORM_WORKSPACE_ID: workspaceId } = parsed;
      if (workspaceId) envFileOfWorkspaceId.set(workspaceId, envPath);
      for (const [key, value] of Object.entries(parsed)) {
        // Skip if the variable was originally set in the environment
        if (originalEnvKeys.has(key)) {
          continue;
        }
        // Allow overwriting between env files
        process.env[key] = value;
      }
    }
  };

  load(envFiles, true);
  load(envFilesIfExists, false);
}

// ============================================================================
// Argument Definitions
// ============================================================================

/** Name and short alias of the `--json` flag. */
const JSON_ARG_NAME = "json";
const JSON_ARG_ALIAS = "j";
const VERBOSE_ARG_NAME = "verbose";

const GLOBAL_FLAG_PARSER_OPTIONS = {
  aliasMap: new Map([[JSON_ARG_ALIAS, JSON_ARG_NAME]]),
  booleanFlags: new Set([JSON_ARG_NAME, VERBOSE_ARG_NAME]),
  defaultNegationDisabledFields: new Set<string>(),
};

let globalArgsWereApplied = false;

/**
 * Report whether the global arguments have been applied, which happens only
 * after every argument of the command parsed and validated.
 * @returns True once the `--json` effect has run
 */
export function globalArgsApplied(): boolean {
  return globalArgsWereApplied;
}

/**
 * Read the value tokens set for a global boolean flag, coerced the way the CLI
 * coerces the flag and its environment variable.
 * @param tokens - Tokens of the flag, each optionally carrying `=value`
 * @param name - Flag name
 * @returns `true`, `false`, a rejected value unchanged, or undefined when no token sets it
 */
function parseGlobalFlag(tokens: string[], name: string): unknown {
  return parseArgv(tokens, GLOBAL_FLAG_PARSER_OPTIONS).options[name];
}

/**
 * Report whether the command line turns `--json` on.
 *
 * A failure during argument parsing or validation ends the command before the
 * `--json` effect sets the logger's mode, so the flag is read from argv instead.
 * @param argv - Command-line arguments after the executable and script path
 * @returns True when argv sets `--json` or `-j` to true
 */
export function jsonFlagRequested(argv: readonly string[]): boolean {
  return earlyGlobalArgs(argv)[JSON_ARG_NAME] === true;
}

/**
 * Report what requested JSON output, reading the command line, the environment,
 * and the recorded AI coding agent the same way the `--json` argument would.
 * @param argv - Command-line arguments after the executable and script path
 * @returns What requested JSON output, or undefined when it is off
 */
export function requestedJsonModeSource(argv: readonly string[]): JsonModeSource | undefined {
  const flag = earlyGlobalArgs(argv)[JSON_ARG_NAME];
  if (flag === true) return jsonFlagSource();
  if (flag !== undefined) return undefined;
  const env = readRawEnv("TAILOR_JSON_OUTPUT");
  if (env !== undefined) return parseJsonOutputEnv(env) === true ? "env" : undefined;
  return jsonDefaultAgent() !== undefined ? "agent" : undefined;
}

/**
 * Read a `TAILOR_JSON_OUTPUT` value the way `--json` reads it.
 * @param value - The variable's value
 * @returns `true`, `false`, or a value `--json` rejects unchanged
 */
function parseJsonOutputEnv(value: string): unknown {
  return parseGlobalFlag([`--${JSON_ARG_NAME}=${value}`], JSON_ARG_NAME);
}

/**
 * Name what selected JSON output when the command line turns `--json` on: both it and
 * `TAILOR_JSON_OUTPUT` when the variable is set to anything `--json` does not read as false, since
 * restoring prompts then takes unsetting the variable too.
 * @returns What selected JSON output
 */
function jsonFlagSource(): "both" | "flag" {
  const env = readRawEnv("TAILOR_JSON_OUTPUT");
  return env !== undefined && parseJsonOutputEnv(env) !== false ? "both" : "flag";
}

/**
 * Prepare a failure that ended the command before the global arguments were
 * applied (see {@link globalArgsApplied}): apply `--verbose`, and when the
 * command line, the environment, or the recorded AI coding agent asked for JSON
 * output, turn it on and name a plain argument-parsing error `INVALID_ARGUMENTS`.
 * @param error - Failure about to be rendered
 * @param argv - Command-line arguments after the executable and script path
 */
export function resolveEarlyFailure(error: unknown, argv: readonly string[]): void {
  const verbose = earlyGlobalArgs(argv)[VERBOSE_ARG_NAME];
  if (typeof verbose === "boolean") logger.verbose = verbose;
  const source = requestedJsonModeSource(argv);
  if (!source) return;
  logger.setJsonMode(true, source);
  if (
    error instanceof Error &&
    Object.getPrototypeOf(error) === Error.prototype &&
    !Object.hasOwn(error, "code")
  ) {
    withErrorDiagnostics(error, { code: "INVALID_ARGUMENTS" });
  }
}

/**
 * Name what set the `--json` value, the way the logger records it.
 * @param source - Where the value was read from
 * @returns What selected JSON output when the value is true
 */
function jsonArgSource(source: ArgSource | undefined): JsonModeSource {
  if (source === "env") return "env";
  // Only a recorded AI coding agent makes the default true.
  if (source === "default") return "agent";
  return jsonFlagSource();
}

export interface CommonArgsOptions {
  /** Extra short alias for `--verbose` (e.g. `"v"`), for plugins that need one */
  verboseAlias?: string | undefined;
}

/**
 * Build the common arguments for all CLI commands. CLI plugins call this so
 * their forwarded global flags parse identically to the host Tailor CLI and
 * feed the same logger state. Only the host CLI records a detected AI coding
 * agent, so under an agent `--json` defaults to true there but not in plugins.
 *
 * NOTE: --env-file and --env-file-if-exists collide with Node.js flags due to a bug
 * (https://github.com/nodejs/node/issues/54232). Node.js parses these even after the
 * script path, causing warnings (twice due to tsx loader).
 * @param options - Per-plugin adjustments to the shared arguments
 * @returns Argument shape suitable for spreading into a command schema
 */
export function createCommonArgs(options: CommonArgsOptions = {}) {
  return {
    "env-file": arg(z.array(z.string()).optional(), {
      alias: "e",
      description: "Path to an environment file, repeatable (error if not found)",
      completion: { type: "file", matcher: [".env.*", ".env"] },
    }),
    "env-file-if-exists": arg(z.array(z.string()).optional(), {
      description: "Path to an environment file, repeatable (ignored if not found)",
      completion: { type: "file", matcher: [".env.*", ".env"] },
      // Sets nothing new after loadEnvFilesFromArgv; loads the files for runs that skip it.
      effect: (_value, { args }) => {
        loadEnvFiles(
          args["env-file"] as string[] | undefined,
          args["env-file-if-exists"] as string[] | undefined,
        );
      },
    }),
    [VERBOSE_ARG_NAME]: arg(z.boolean().default(false), {
      ...(options.verboseAlias === undefined ? {} : { alias: options.verboseAlias }),
      description: "Enable verbose logging",
      negation: true,
      effect: (value, { args }) => {
        logger.verbose = args.$source?.(VERBOSE_ARG_NAME) === "cli" ? value : undefined;
      },
    }),
    [JSON_ARG_NAME]: arg(
      z.boolean().default(() => jsonDefaultAgent() !== undefined),
      {
        alias: JSON_ARG_ALIAS,
        description: "Output as JSON",
        negation: true,
        env: "TAILOR_JSON_OUTPUT",
        effect: (value, { args }) => {
          globalArgsWereApplied = true;
          logger.setJsonMode(value, jsonArgSource(args.$source?.(JSON_ARG_NAME)));
        },
      },
    ),
  } satisfies ArgsShape;
}

/**
 * Common arguments for all CLI commands
 */
export const commonArgs = createCommonArgs();

/**
 * Read the global options from the command line before the command is resolved,
 * wherever they sit relative to the subcommand name. Nothing after `--` is read.
 * @param argv - Command-line arguments after the executable and script path
 * @param options - Options passed to {@link createCommonArgs} for the global arguments
 * @returns The raw values argv gives each option, by field name; an option that takes a value
 *   but is given none is `true`
 */
function earlyGlobalArgs(
  argv: readonly string[],
  options: CommonArgsOptions = {},
): Record<string, unknown> {
  return extractGlobalArgs(
    argv,
    extractFields(z.strictObject({ ...createCommonArgs(options), profile: workspaceArgs.profile })),
  );
}

/**
 * Keep the values of a repeatable option that are strings.
 * @param value - What {@link earlyGlobalArgs} read for the option
 * @returns The values given with the option, without a bare `true` from a missing value
 */
function stringValues(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

/** Env file paths given on the command line, in the order given. */
interface EnvFileArgs {
  envFiles: string[];
  envFilesIfExists: string[];
}

/**
 * Read the env file paths given on the command line.
 * @param argv - Command-line arguments after the executable and script path
 * @param options - Options passed to {@link createCommonArgs} for the global arguments
 * @returns Every `--env-file` and `--env-file-if-exists` value before `--`
 */
export function readEnvFileArgs(
  argv: readonly string[],
  options: CommonArgsOptions = {},
): EnvFileArgs {
  const given = earlyGlobalArgs(argv, options);
  return {
    envFiles: stringValues(given["env-file"]),
    envFilesIfExists: stringValues(given["env-file-if-exists"]),
  };
}

/**
 * Read the profile the command line names, before the command is resolved.
 * @param argv - Command-line arguments after the executable and script path
 * @param options - Options passed to {@link createCommonArgs} for the global arguments
 * @returns The `--profile` or `-p` value, or undefined when argv gives none or an empty one
 */
export function readProfileArg(
  argv: readonly string[],
  options: CommonArgsOptions = {},
): string | undefined {
  const profile = earlyGlobalArgs(argv, options).profile;
  return typeof profile === "string" && profile !== "" ? profile : undefined;
}

let envFilesFromArgv: EnvFileArgs = { envFiles: [], envFilesIfExists: [] };

/**
 * Make {@link recoveryContextArgs} pass on the env files given on a command
 * line, as absolute paths, without loading them.
 * @param argv - Command-line arguments after the executable and script path
 * @param options - Options passed to {@link createCommonArgs} for the global arguments
 * @returns A function that restores the env files recorded before
 */
export function recordEnvFileArgs(
  argv: readonly string[],
  options: CommonArgsOptions = {},
): () => void {
  const previous = envFilesFromArgv;
  const { envFiles, envFilesIfExists } = readEnvFileArgs(argv, options);
  const absolute = (file: string) => path.resolve(process.cwd(), file);
  envFilesFromArgv = {
    envFiles: envFiles.map(absolute),
    envFilesIfExists: envFilesIfExists.map(absolute),
  };
  return () => {
    envFilesFromArgv = previous;
  };
}

/**
 * Load the env files given on the command line, so that options backed by an
 * environment variable read the values these files set. Call it before the
 * CLI parses its arguments, such as from the `setup` hook of `runMain`.
 * Hinted follow-up commands load the same files.
 * @param argv - Command-line arguments after the executable and script path
 * @param options - Options passed to {@link createCommonArgs} for the global arguments
 */
export function loadEnvFilesFromArgv(
  argv: readonly string[],
  options: CommonArgsOptions = {},
): void {
  recordEnvFileArgs(argv, options);
  loadEnvFiles(envFilesFromArgv.envFiles, envFilesFromArgv.envFilesIfExists);
}

/**
 * Arguments for commands that require workspace context
 */
export const workspaceArgs = {
  "workspace-id": arg(z.string().optional(), {
    alias: "w",
    description: "Workspace ID",
    env: "TAILOR_PLATFORM_WORKSPACE_ID",
    completion: { type: "none" },
  }),
  profile: arg(z.string().optional(), {
    alias: "p",
    description: "Workspace profile",
    env: "TAILOR_PLATFORM_PROFILE",
    completion: { type: "none" },
  }),
} satisfies ArgsShape;

/** File name of the Tailor config */
export const CONFIG_FILE_NAME = "tailor.config.ts";

/**
 * Format the --config argument for remediation command hints so they target
 * the same config the current run used. The `--config=<value>` form keeps a
 * leading-hyphen path bound as the option value.
 * @param {string} [configPath] - Config path the current run used, if any
 * @returns {string | undefined} `--config=<path>` argument, or undefined when the config is `tailor.config.ts` in the current directory
 */
export function formatConfigArg(configPath?: string): string | undefined {
  if (!configPath) return undefined;
  const relativeConfigPath = path.relative(process.cwd(), configPath);
  if (relativeConfigPath === CONFIG_FILE_NAME) return undefined;
  return `--config=${relativeConfigPath}`;
}

/** Profile and workspace selection the current run used. */
export interface RecoveryContext {
  profile?: string | undefined;
  workspaceId?: string | undefined;
}

/**
 * Arguments that make a hinted follow-up command load the same env files and
 * select the same profile and workspace as the current run. The env files are
 * those {@link loadEnvFilesFromArgv} loaded, as absolute paths so they load
 * from any directory; a run that loaded none, such as a programmatic call,
 * passes none on. The `--option=<value>` form keeps a leading-hyphen value
 * bound as the option value.
 * @param {RecoveryContext} context - Profile and workspace id the current run used
 * @returns {readonly string[]} Arguments to append to the hinted command
 */
export function recoveryContextArgs(context: RecoveryContext): readonly string[] {
  const { envFiles, envFilesIfExists } = envFilesFromArgv;
  // oxlint-disable local/no-hand-built-context-args -- the helper the rule points to
  return [
    ...envFiles.map((file) => `--env-file=${file}`),
    ...envFilesIfExists.map((file) => `--env-file-if-exists=${file}`),
    ...(context.workspaceId ? [`--workspace-id=${context.workspaceId}`] : []),
    ...(context.profile ? [`--profile=${context.profile}`] : []),
  ];
  // oxlint-enable local/no-hand-built-context-args
}

/**
 * Arguments for a hinted `tailor profile update` command. The profile name
 * comes first unless it starts with a hyphen, which only parses after `--`.
 * @param {string} profile - Profile to update
 * @param {readonly string[]} options - Options to set on the profile
 * @returns {readonly string[]} Arguments following the `tailor` executable
 */
export function profileUpdateArgs(profile: string, options: readonly string[]): readonly string[] {
  return profile.startsWith("-")
    ? ["profile", "update", ...options, "--", profile]
    : ["profile", "update", profile, ...options];
}

/**
 * Shared config arg for commands that accept a config file path
 */
export const configArg = {
  config: arg(z.string().optional(), {
    alias: "c",
    description: `Path to Tailor config file (default: the nearest ${CONFIG_FILE_NAME} in the current or a parent directory)`,
    env: "TAILOR_CONFIG_PATH",
    completion: { type: "file", extensions: ["ts"] },
  }),
} satisfies ArgsShape;

/**
 * Arg for commands that act on one application of the config
 * @param withSeveral - What happens without it when the config defines several applications
 * @param subject - What the option names
 * @returns The `--app` arg
 */
export function appArg(withSeveral: string, subject = "Application of the config") {
  return {
    app: arg(z.string().optional(), {
      description: `${subject} (default: the only application the config defines; with several, ${withSeveral})`,
      completion: { type: "none" },
    }),
  } satisfies ArgsShape;
}

/**
 * Shared config arg for commands that accept one or more comma-separated config file paths
 */
export const multiConfigArg = {
  config: arg(z.string().optional(), {
    alias: "c",
    description: `Path to SDK config file (default: the nearest ${CONFIG_FILE_NAME} in the current or a parent directory). Use comma-separated paths to deploy multiple apps together.`,
    env: "TAILOR_CONFIG_PATH",
    completion: { type: "file", extensions: ["ts"] },
  }),
} satisfies ArgsShape;

/**
 * Read the deploy config paths set through the environment.
 * @returns TAILOR_CONFIG_PATH; an empty value counts as not set
 */
export function readDeployConfigPathEnv(): string | undefined {
  return readStringEnv("TAILOR_CONFIG_PATH");
}

/**
 * Arguments for commands that interact with deployed resources (includes config)
 */
export const deploymentArgs = {
  ...workspaceArgs,
  ...configArg,
} satisfies ArgsShape;

/**
 * Arguments for commands that require confirmation
 */
export const confirmationArgs = {
  yes: arg(z.boolean().default(false), {
    alias: "y",
    description: "Skip confirmation prompts",
  }),
} satisfies ArgsShape;

const lockWaitTimeoutArg = (description: string) =>
  arg(waitDurationArg.default("0s"), { description, env: "TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT" });

/** Arguments of the commands that take the workspace's deploy lock. */
export const deployLockArgs = {
  "lock-wait-timeout": lockWaitTimeoutArg(
    "How long to wait while another run holds the workspace's deploy lock (e.g. 30s, 5m)",
  ),
} satisfies ArgsShape;

/** {@link deployLockArgs} of the commands that also wait for the TailorDB migration of an earlier run. */
export const workspaceDeployLockArgs = {
  "lock-wait-timeout": lockWaitTimeoutArg(
    "How long to wait for another run's deploy lock or a running TailorDB migration (e.g. 30s, 5m)",
  ),
} satisfies ArgsShape;

/** The parsed {@link deployLockArgs}. */
export type DeployLockWaitTimeoutArgs = { readonly "lock-wait-timeout": string };

/**
 * Read how long a command waits for the deploy lock.
 * @param args - The command's {@link deployLockArgs}
 * @returns Milliseconds
 */
export function deployLockWaitTimeout(args: DeployLockWaitTimeoutArgs): number {
  return parseDuration(args["lock-wait-timeout"] || "0s");
}

/** Suggestion for a confirmation prompt that {@link confirmationArgs} skips but cannot be shown. */
export const SKIP_CONFIRMATION_SUGGESTION = "Pass --yes to skip the confirmation.";

/**
 * Arguments for commands that require organization context
 */
export const organizationArgs = {
  "organization-id": arg(z.string(), {
    alias: "o",
    description: "Organization ID",
    env: "TAILOR_PLATFORM_ORGANIZATION_ID",
    completion: { type: "none" },
  }),
} satisfies ArgsShape;

/**
 * Arguments for list commands that accept `--order` / `--limit`. Sort
 * order defaults to `desc` (newest first) because most callers want the
 * latest items; pass `--order asc` to opt in to ascending order. The
 * limit is unbounded by default so existing invocations keep returning
 * every item; pass `--limit N` to cap the result size.
 * @param defaultOrder - Default value for `--order` (defaults to `"desc"`)
 * @returns Argument shape suitable for spreading into a command schema
 */
export const paginationArgs = (defaultOrder: Order = "desc") =>
  ({
    order: arg(orderArg.default(defaultOrder), {
      description: "Sort order (asc or desc)",
    }),
    limit: arg(nonNegativeIntArg.optional(), {
      alias: "l",
      description: "Maximum number of items to return (0 or omit: unlimited)",
    }),
  }) satisfies ArgsShape;

/**
 * Arguments for time-series log list commands. Defaults to newest-first
 * (`desc`) and a 50-item cap so that listing stays responsive on busy
 * workspaces. Pass `--limit 0` to disable the cap and fetch all entries.
 */
export const pagedLogArgs = {
  order: arg(orderArg.default("desc"), {
    description: "Sort order (asc or desc)",
  }),
  limit: arg(nonNegativeIntArg.default(50), {
    alias: "l",
    description: "Maximum number of items to return (0: unlimited)",
  }),
} satisfies ArgsShape;

/**
 * Arguments for commands that require folder context
 */
export const folderArgs = {
  "folder-id": arg(z.string(), {
    alias: "f",
    description: "Folder ID",
    env: "TAILOR_PLATFORM_FOLDER_ID",
    completion: { type: "none" },
  }),
} satisfies ArgsShape;

type LocationIdName = "organization-id" | "folder-id";

type LocationIdArgs = {
  [name in LocationIdName]?: string | undefined;
} & {
  $source?: ((name: LocationIdName) => ArgSource) | undefined;
};

/**
 * Read the organization and folder ID options.
 * @param args - Parsed command arguments
 * @returns Organization and folder IDs; empty values from the environment count as not given
 */
export function locationIds(args: LocationIdArgs): {
  organizationId?: string | undefined;
  folderId?: string | undefined;
} {
  const read = (name: LocationIdName) => {
    const value = args[name];
    return value === "" && args.$source?.(name) === "env" ? undefined : value;
  };
  return { organizationId: read("organization-id"), folderId: read("folder-id") };
}

export type CommonArgsType = z.infer<z.ZodObject<typeof commonArgs>>;
