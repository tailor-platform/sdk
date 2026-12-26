import { parseBoolean } from "./parse-boolean";
import { parsePositiveInt } from "./parse-positive-int";

interface CLIEnvVarBase {
  /** The variable's row in the CLI reference: user-facing Markdown, the default left out. */
  description: string;
  /** Only the SDK's own tests and tooling set the variable, so the CLI reference leaves it out. */
  internal?: true;
}

interface StringEnvVar extends CLIEnvVarBase {
  kind: "string";
  default?: string;
}

interface BooleanEnvVar extends CLIEnvVarBase {
  kind: "boolean";
  default: boolean;
}

interface PositiveIntEnvVar extends CLIEnvVarBase {
  kind: "positiveInt";
  default?: number;
}

/** A boolean that only the option declaring it in `env:` parses, by that option's rules. */
interface FlagEnvVar extends CLIEnvVarBase {
  kind: "flag";
  default?: never;
}

/**
 * How the accessors below read an environment variable: an empty value counts as unset, and a value
 * the kind does not parse falls back to `default`. An option that declares the variable in `env:`
 * parses the value by its own rules instead.
 */
export type CLIEnvVarEntry = StringEnvVar | BooleanEnvVar | PositiveIntEnvVar | FlagEnvVar;

/**
 * Every environment variable the CLI reads by a `TAILOR_` name, and the others the CLI reference
 * documents, in the order the reference lists them. The reference's table is generated from it by
 * `pnpm docs:update`.
 */
export const cliEnvVars = {
  TAILOR_PLATFORM_WORKSPACE_ID: {
    kind: "string",
    description: "Workspace ID for deployment commands",
  },
  TAILOR_PLATFORM_ORGANIZATION_ID: {
    kind: "string",
    description: "Organization ID for organization commands",
  },
  TAILOR_PLATFORM_FOLDER_ID: {
    kind: "string",
    description: "Folder ID for folder commands",
  },
  TAILOR_PLATFORM_TOKEN: {
    kind: "string",
    description: "Authentication token (alternative to `login`)",
  },
  TAILOR_PLATFORM_PROFILE: {
    kind: "string",
    description: "Workspace profile name",
  },
  TAILOR_CONFIG_PATH: {
    kind: "string",
    description: "Path to Tailor config file",
  },
  TAILOR_DTS_PATH: {
    kind: "string",
    description: "Output path for generated `tailor.d.ts` type definition file",
  },
  TAILOR_BUILD_OUTPUT_DIR: {
    kind: "string",
    description: "Directory where the CLI writes build output and caches, such as function bundles",
    default: ".tailor",
  },
  TAILOR_PLATFORM_MACHINE_USER_CLIENT_ID: {
    kind: "string",
    description: "Client ID for `login --machine-user`",
  },
  TAILOR_PLATFORM_MACHINE_USER_CLIENT_SECRET: {
    kind: "string",
    description: "Client secret for `login --machine-user`",
  },
  TAILOR_PLATFORM_MACHINE_USER_NAME: {
    kind: "string",
    description:
      "Default machine user name for `query`, `workflow start`, `workflow run`, `function run`, `machineuser token`; `<auth>/<name>` names its Auth service too",
  },
  TAILOR_PLATFORM_URL: {
    kind: "string",
    description:
      "Platform API base URL. Saved into profiles created with `profile create --platform-url`",
  },
  TAILOR_PLATFORM_OAUTH2_CLIENT_ID: {
    kind: "string",
    description:
      "OAuth2 client ID for user login. Saved into profiles created with `profile create --oauth2-client-id`",
  },
  TAILOR_PLATFORM_CONSOLE_URL: {
    kind: "string",
    description:
      "Console base URL. Saved into profiles created with `profile create --console-url`",
  },
  TAILOR_JSON_OUTPUT: {
    kind: "flag",
    description:
      "Default every command to JSON output, taking the values `--json` takes (see [JSON Output](#json-output))",
  },
  TAILOR_BUNDLE_CONCURRENCY: {
    kind: "positiveInt",
    description:
      "Max concurrent bundle workers for `deploy` (resolvers/executors/workflows). Defaults to CPU count",
  },
  TAILOR_APPLY_CONCURRENCY: {
    kind: "positiveInt",
    description: "Max concurrent platform RPCs during `apply`/`deploy`",
    // Tames the create burst of a fresh workspace, which triggers the Platform's `already_exists`
    // race on compound creates, while still deploying quickly.
    default: 16,
  },
  TAILOR_DEPLOY_BUILD_ONLY: {
    kind: "boolean",
    description:
      "Make `deploy` bundle the functions and exit, without login or a workspace (see [`deploy`](./cli/application.md#deploy))",
    default: false,
  },
  TAILOR_DEPLOY_LOCK_WAIT_TIMEOUT: {
    kind: "string",
    description:
      "Default of `--lock-wait-timeout`, such as `5m`: how long to wait for another run's deploy lock or a running TailorDB migration; no wait when unset (see [Deploy lock](./cli/workspace.md#deploy-lock))",
  },
  TAILOR_CI_ALLOW_ID_INJECTION: {
    kind: "boolean",
    description:
      "Let `deploy` in CI assign an app ID that `.github/tailor.lock` does not record, for pipelines that deploy a fresh application on every run (see [GitHub Actions](./github-actions.md))",
    default: false,
  },
  TAILOR_INLINE_SOURCEMAP: {
    kind: "boolean",
    description:
      "Embed an inline sourcemap in bundled functions when the config does not set `buildOptions.inlineSourcemap`",
    default: true,
  },
  TAILOR_QUERY_NEWLINE_ON_ENTER: {
    kind: "boolean",
    description:
      "In the `query` REPL, make Enter insert a newline and Shift+Enter submit, when `--newline-on-enter` is not passed",
    default: true,
  },
  VISUAL: {
    kind: "string",
    description: "Preferred editor for commands that open files (e.g., `vim`, `code`, `nano`)",
  },
  EDITOR: {
    kind: "string",
    description: "Editor for commands that open files when `VISUAL` is unset",
  },
  TAILOR_GITHUB_ACTIONS_ANNOTATIONS: {
    kind: "boolean",
    description: "GitHub Actions failure annotations",
    default: true,
  },
  TAILOR_CRASH_REPORTS_LOCAL: {
    kind: "boolean",
    description: "Local crash log writing",
    default: true,
  },
  TAILOR_CRASH_REPORTS_REMOTE: {
    kind: "boolean",
    description: "Automatic crash report submission",
    default: false,
  },
  TAILOR_NOTIFICATION_BANNER: {
    kind: "boolean",
    description:
      "Unread WARNING/CRITICAL notifications listed after a command in an interactive terminal",
    default: true,
  },
  XDG_CONFIG_HOME: {
    kind: "string",
    description:
      "Absolute path under which the CLI keeps `tailor-platform/` (stored logins, profiles, crash reports, query history). Defaults to `~/.config`",
  },
  TAILOR_DEPLOY_LOCK: {
    kind: "string",
    description:
      "Deploy lock a running command holds, which it passes to the commands its hooks run: workspace ID, token, and the file with the lock's deadline",
    internal: true,
  },
  TAILOR_CRASH_REPORT_ENDPOINT: {
    kind: "string",
    description: "Endpoint crash reports are sent to, in place of the production one",
    internal: true,
  },
} as const satisfies Record<string, CLIEnvVarEntry>;

type CLIEnvVars = typeof cliEnvVars;

export type CLIEnvVarName = keyof CLIEnvVars;

type CLIEnvVarNameOfKind<K extends CLIEnvVarEntry["kind"]> = {
  [N in CLIEnvVarName]: CLIEnvVars[N]["kind"] extends K ? N : never;
}[CLIEnvVarName];

type CLIEnvVarValue<N extends CLIEnvVarName, T> = CLIEnvVars[N] extends { default: unknown }
  ? T
  : T | undefined;

type Environment = Readonly<Record<string, string | undefined>>;

/**
 * Read a string variable. An empty value counts as unset.
 * @param name - The variable
 * @param env - Environment to read
 * @returns The value, else the variable's default
 */
export function readStringEnv<N extends CLIEnvVarNameOfKind<"string">>(
  name: N,
  env: Environment = process.env,
): CLIEnvVarValue<N, string> {
  const entry: StringEnvVar = cliEnvVars[name];
  return (env[name] || entry.default) as CLIEnvVarValue<N, string>;
}

/**
 * Read a boolean variable with {@link parseBoolean}.
 * @param name - The variable
 * @param env - Environment to read
 * @returns The parsed value, else the variable's default when it is unset, empty, or unrecognized
 */
export function readBooleanEnv(
  name: CLIEnvVarNameOfKind<"boolean">,
  env: Environment = process.env,
): boolean {
  return parseBoolean(env[name]) ?? cliEnvVars[name].default;
}

/**
 * Read a positive integer variable with {@link parsePositiveInt}.
 * @param name - The variable
 * @param env - Environment to read
 * @returns The parsed value, else the variable's default when it is unset, empty, or not a positive integer
 */
export function readPositiveIntEnv<N extends CLIEnvVarNameOfKind<"positiveInt">>(
  name: N,
  env: Environment = process.env,
): CLIEnvVarValue<N, number> {
  const entry: PositiveIntEnvVar = cliEnvVars[name];
  return (parsePositiveInt(env[name]) ?? entry.default) as CLIEnvVarValue<N, number>;
}

/**
 * Read a variable exactly as set, for a value that must be parsed the way an option parses it or
 * compared as set.
 * @param name - The variable
 * @param env - Environment to read
 * @returns The value, empty included, or undefined when unset
 */
export function readRawEnv(
  name: CLIEnvVarName,
  env: Environment = process.env,
): string | undefined {
  return env[name];
}

/**
 * Set a registered variable for this process, and the ones it starts, while a run goes on, unless
 * it is set already.
 * @param name - Registered variable name
 * @param value - Value during the run
 * @param run - The run
 * @returns What the run returns
 */
export async function withStringEnv<T>(
  name: CLIEnvVarNameOfKind<"string">,
  value: string,
  run: () => Promise<T>,
): Promise<T> {
  if (process.env[name]) return await run();
  process.env[name] = value;
  try {
    return await run();
  } finally {
    if (process.env[name] === value) delete process.env[name];
  }
}

/**
 * Resolve the profile a command uses: the one passed to it, else `TAILOR_PLATFORM_PROFILE`.
 * @param explicit - Profile passed through an option or argument
 * @returns The profile name, or undefined when neither is set or both are empty
 */
export function resolveProfileName(explicit: string | undefined): string | undefined {
  return explicit || readStringEnv("TAILOR_PLATFORM_PROFILE");
}

/**
 * Run a task that can set `TAILOR_PLATFORM_WORKSPACE_ID` to the workspace it targets, for the config
 * and the child processes to read. The variable gets its earlier value back when the task ends.
 * @param task - Receives the function that sets the variable
 * @returns The task's result
 */
export async function withTargetWorkspaceEnv<T>(
  task: (setTarget: (workspaceId: string) => void) => Promise<T>,
): Promise<T> {
  const name: CLIEnvVarName = "TAILOR_PLATFORM_WORKSPACE_ID";
  const earlier = process.env[name];
  try {
    return await task((workspaceId) => {
      process.env[name] = workspaceId;
    });
  } finally {
    if (earlier === undefined) delete process.env[name];
    else process.env[name] = earlier;
  }
}
