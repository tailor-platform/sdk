import { type ChildProcess, spawn } from "node:child_process";
import { accessSync, constants, readdirSync } from "node:fs";
import * as os from "node:os";
import * as path from "pathe";
import { type CommonArgsOptions, loadEnvFilesFromArgv } from "#/cli/args/args";
import { resolveProfileName } from "#/cli/args/env-vars";
import { loadConfigPath } from "#/cli/config/config-path";
import {
  getOAuth2ClientId,
  getPlatformBaseUrl,
  type PlatformClientConfig,
} from "#/cli/platform/client";
import {
  loadPlatformClientConfig,
  platformConfigFromProfile,
  readEnvironmentToken,
  readPlatformConfig,
  resolveUserTokenKey,
} from "#/cli/platform/context";
import { readPackageJson } from "#/cli/process/package-json";
import { logger } from "#/cli/ui/logger";
import type { CliDeps } from "#/cli/platform/deps";

/**
 * npm packages known to provide a plugin slug, keyed by the slug the
 * dispatcher resolves (command path joined with `-`). Used to suggest an
 * install command when the plugin executable is not found.
 */
const KNOWN_PLUGIN_PACKAGES: Record<string, string> = {
  seed: "@tailor-platform/sdk-plugin-seed",
  setup: "@tailor-platform/sdk-plugin-setup",
  architecture: "@tailor-platform/sdk-plugin-architecture",
  "tailordb-erd": "@tailor-platform/sdk-plugin-tailordb-erd",
  "function-ui": "@tailor-platform/sdk-plugin-function-ui",
  studio: "@tailor-platform/sdk-plugin-studio",
};

/**
 * Options that known plugins pass to `createCommonArgs()`, keyed by plugin
 * slug, so the env files read from forwarded args match the ones the plugin
 * reads.
 */
const KNOWN_PLUGIN_COMMON_ARGS_OPTIONS: ReadonlyMap<string, CommonArgsOptions> = new Map([
  ["seed", { verboseAlias: "v" }],
]);

/**
 * A plugin discovered on the filesystem. `tailor <name>` dispatches to the
 * external `tailor-<name>` executable.
 */
export interface DiscoveredPlugin {
  /** Plugin name (the part after the `<cli>-` prefix). */
  name: string;
  /** Absolute path to the executable. */
  path: string;
  /** Where the executable was found. */
  source: "node_modules" | "path";
}

/** PATH entry separator (`;` on Windows, `:` elsewhere). */
const pathDelimiter = process.platform === "win32" ? ";" : ":";

/**
 * Yield `start` and each ancestor directory up to the filesystem root.
 * @param start - Directory to start from
 * @yields Each ancestor directory, starting with `start`
 */
function* ancestorDirs(start: string): Generator<string> {
  let dir = path.resolve(start);
  // Walk up until `dirname` stops changing (the filesystem root), yielding the
  // root on the final iteration.
  let parent = path.dirname(dir);
  while (parent !== dir) {
    yield dir;
    dir = parent;
    parent = path.dirname(dir);
  }
  yield dir;
}

/** Fallback executable extensions when `PATHEXT` is unset (Windows). */
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD;.PS1";

/**
 * Lowercased executable extensions from `PATHEXT` (Windows).
 * @returns Recognized executable extensions (e.g. `.exe`, `.cmd`)
 */
function windowsExecutableExts(): string[] {
  return (process.env.PATHEXT ?? DEFAULT_PATHEXT)
    .split(";")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Check whether a path exists and is runnable: X_OK on POSIX; on Windows, the
 * file must exist and either be extension-less (shebang script) or carry a
 * `PATHEXT` extension, so plain data files are not mistaken for plugins.
 * @param filePath - Path to check
 * @returns Whether the path is an executable file
 */
function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === "win32" ? constants.F_OK : constants.X_OK);
  } catch {
    return false;
  }
  if (process.platform === "win32") {
    const ext = path.extname(filePath).toLowerCase();
    return ext === "" || windowsExecutableExts().includes(ext);
  }
  return true;
}

/**
 * Candidate file names for a plugin binary, accounting for Windows extensions.
 * @param binName - Base binary name (e.g. `tailor-foo`)
 * @returns Ordered candidate file names
 */
function binaryCandidates(binName: string): string[] {
  if (process.platform !== "win32") {
    return [binName];
  }
  // Bare name first (shebang scripts), then PATHEXT variants.
  return [binName, ...windowsExecutableExts().map((ext) => `${binName}${ext}`)];
}

/**
 * Directories on the user's PATH.
 * @returns PATH entries
 */
function pathDirs(): string[] {
  return (process.env.PATH ?? "").split(pathDelimiter).filter(Boolean);
}

/**
 * Nearest `node_modules/.bin` directories, walking up from the current working
 * directory. Project-local bins take precedence over those higher in the tree.
 * @returns Ordered `node_modules/.bin` directories
 */
function nodeModulesBinDirs(): string[] {
  const dirs: string[] = [];
  for (const dir of ancestorDirs(process.cwd())) {
    dirs.push(path.join(dir, "node_modules", ".bin"));
  }
  return dirs;
}

/**
 * Find the first existing executable for the given base name across a set of
 * directories.
 * @param dirs - Directories to search
 * @param binName - Base binary name
 * @returns Absolute path, or undefined when not found
 */
function findExecutableIn(dirs: string[], binName: string): string | undefined {
  const candidates = binaryCandidates(binName);
  for (const dir of dirs) {
    for (const candidate of candidates) {
      const full = path.join(dir, candidate);
      if (isExecutable(full)) return full;
    }
  }
  return undefined;
}

/**
 * Resolve a plugin executable by name.
 * Search order: project-local `node_modules/.bin` (nearest first), then PATH.
 * @param name - Plugin name (without the `<cli>-` prefix)
 * @param cliName - The host CLI name (e.g. `tailor`)
 * @returns The discovered plugin, or null when not found
 */
export function resolvePlugin(name: string, cliName: string): DiscoveredPlugin | null {
  // Reject names that could escape the `<cli>-` prefix via path traversal
  // (e.g. `../evil`) or embed a NUL, before joining them into a filesystem path.
  if (name.includes("/") || name.includes("\\") || name.includes("\0")) {
    return null;
  }
  const binName = `${cliName}-${name}`;

  const fromNodeModules = findExecutableIn(nodeModulesBinDirs(), binName);
  if (fromNodeModules) {
    return { name, path: fromNodeModules, source: "node_modules" };
  }

  const fromPath = findExecutableIn(pathDirs(), binName);
  if (fromPath) {
    return { name, path: fromPath, source: "path" };
  }

  return null;
}

/**
 * Strip a known binary extension from a file name (Windows).
 * @param fileName - File name
 * @returns File name without a recognized executable extension
 */
function stripBinExt(fileName: string): string {
  if (process.platform !== "win32") return fileName;
  const ext = path.extname(fileName);
  return ext ? fileName.slice(0, -ext.length) : fileName;
}

/**
 * Discover all plugins reachable from `node_modules/.bin` and PATH.
 * Earlier entries win on name collisions (project-local over PATH).
 * @param cliName - The host CLI name (e.g. `tailor`)
 * @returns Discovered plugins, deduped by name
 */
export function listPlugins(cliName: string): DiscoveredPlugin[] {
  const prefix = `${cliName}-`;
  const seen = new Map<string, DiscoveredPlugin>();

  const scan = (dirs: string[], source: DiscoveredPlugin["source"]) => {
    for (const dir of dirs) {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        continue;
      }
      for (const entry of entries) {
        const base = stripBinExt(entry);
        if (!base.startsWith(prefix) || base.length === prefix.length) continue;
        const name = base.slice(prefix.length);
        if (seen.has(name)) continue;
        const full = path.join(dir, entry);
        if (!isExecutable(full)) continue;
        seen.set(name, { name, path: full, source });
      }
    }
  };

  scan(nodeModulesBinDirs(), "node_modules");
  scan(pathDirs(), "path");

  return [...seen.values()];
}

/**
 * Options for {@link buildPluginEnv}.
 */
interface PluginContextOptions {
  /** Active profile used to resolve the workspace, user, and token. */
  profile?: string | undefined;
  /** Platform access that resolves the workspace and token. */
  deps: CliDeps;
}

/**
 * Resolve the active user identifier, preferring the stored email over the
 * user ID. An environment token's identity is not a config user, so
 * none is resolved while one is set.
 * @param profile - Active profile name; falls back to TAILOR_PLATFORM_PROFILE
 * @returns The resolved user (email when known), or undefined when not logged in or an environment
 *   token is set
 */
async function resolveActiveUser(profile?: string): Promise<string | undefined> {
  if (readEnvironmentToken()) return undefined;
  const config = await readPlatformConfig();
  const selectedProfile = resolveProfileName(profile);
  const profileEntry = selectedProfile ? config.profiles[selectedProfile] : undefined;
  const user = selectedProfile ? profileEntry?.user : config.current_user;
  if (!user) return undefined;
  const userKey = resolveUserTokenKey(config, user, platformConfigFromProfile(profileEntry));
  return config.users[userKey]?.email ?? user;
}

/**
 * Build the environment variables injected into a dispatched plugin.
 * Workspace, user, and token are resolved best-effort: whichever the current
 * context can provide is injected, and the rest are omitted so auth-free
 * plugins still run.
 * @param options - Plugin context options
 * @returns Environment variables to merge into the child process env
 */
async function buildPluginEnv(options: PluginContextOptions): Promise<Record<string, string>> {
  const { profile, deps } = options;
  const env: Record<string, string> = {};

  const binPath = process.argv[1];
  if (binPath) {
    env.TAILOR_BIN = binPath;
  }

  try {
    const { version } = await readPackageJson();
    if (version) env.TAILOR_VERSION = version;
  } catch {
    // Version is informational; skip when unavailable.
  }

  const configPath = loadConfigPath();
  if (configPath) {
    env.TAILOR_CONFIG_PATH = configPath;
  }

  // Resolve the active profile's platform settings so the injected URL and
  // OAuth client match the profile the token and workspace belong to.
  let platformConfig: PlatformClientConfig | undefined;
  try {
    platformConfig = await loadPlatformClientConfig({ profile, allowMissingProfile: true });
  } catch {
    // Fall back to env/default platform settings when the profile is unreadable.
  }
  env.TAILOR_PLATFORM_URL = getPlatformBaseUrl(platformConfig);
  env.TAILOR_PLATFORM_OAUTH2_CLIENT_ID = getOAuth2ClientId(platformConfig);

  try {
    env.TAILOR_PLATFORM_WORKSPACE_ID = await deps.loadWorkspaceId({ profile });
  } catch {
    // No workspace resolvable; plugins that need it surface their own error.
  }

  try {
    const user = await resolveActiveUser(profile);
    if (user) env.TAILOR_PLATFORM_USER = user;
  } catch {
    // User context is best-effort; skip when the config is unreadable.
  }

  try {
    const token = await deps.loadAccessToken({ profile });
    if (token) env.TAILOR_PLATFORM_TOKEN = token;
  } catch {
    // Not logged in (or no token): dispatch without a token so auth-free
    // plugins still work. Auth-requiring plugins surface their own error
    // (e.g. via `tailor auth token`).
  }

  return env;
}

/**
 * Map an exit signal to a conventional exit code (128 + signal number).
 * @param signal - Signal name
 * @returns Exit code
 */
function signalToExitCode(signal: NodeJS.Signals): number {
  const num = os.constants.signals[signal];
  return typeof num === "number" ? 128 + num : 1;
}

/**
 * Build the command + args for spawning a plugin, handling Windows shebang
 * scripts via `sh` (following the `gh` extension dispatcher).
 * @param pluginPath - Resolved plugin executable path
 * @param args - Args to forward to the plugin
 * @returns Spawn command, args, and whether a shell is required
 */
function buildSpawnTarget(
  pluginPath: string,
  args: readonly string[],
): { command: string; args: string[]; shell: boolean } {
  if (process.platform !== "win32") {
    return { command: pluginPath, args: [...args], shell: false };
  }

  const ext = path.extname(pluginPath).toLowerCase();
  if (ext === ".exe" || ext === ".com") {
    return { command: pluginPath, args: [...args], shell: false };
  }
  if (ext === ".cmd" || ext === ".bat") {
    // .cmd/.bat must run through the shell on Windows.
    return { command: pluginPath, args: [...args], shell: true };
  }
  if (ext === ".ps1") {
    // PowerShell scripts are not directly executable via spawn.
    const pwsh =
      findExecutableIn(pathDirs(), "pwsh") ??
      findExecutableIn(pathDirs(), "powershell") ??
      "powershell";
    return {
      command: pwsh,
      args: ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", pluginPath, ...args],
      shell: false,
    };
  }

  // Extension-less shebang script: dispatch through `sh` (Git for Windows).
  const sh = findExecutableIn(pathDirs(), "sh") ?? "sh";
  return { command: sh, args: ["-c", 'command "$@"', "--", pluginPath, ...args], shell: false };
}

/**
 * Extract an explicit `--profile`/`-p` value from args forwarded to a plugin,
 * so the injected platform context matches the profile the plugin will use.
 * Scanning stops at a `--` terminator; the last occurrence wins.
 * @param args - Args forwarded to the plugin
 * @returns The explicit profile value, or undefined when not present
 */
export function explicitProfileFromArgs(args: readonly string[]): string | undefined {
  let profile: string | undefined;
  // oxlint-disable local/no-hand-built-context-args -- parses the profile flag, not a suggested command
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token === undefined || token === "--") break;
    if (token === "--profile" || token === "-p") {
      const next = args[i + 1];
      if (next !== undefined && !next.startsWith("-")) {
        profile = next;
        i++;
      }
      continue;
    }
    if (token.startsWith("--profile=")) {
      profile = token.slice("--profile=".length);
    } else if (token.startsWith("-p=")) {
      profile = token.slice("-p=".length);
    }
  }
  // oxlint-enable local/no-hand-built-context-args
  return profile || undefined;
}

/**
 * Parameters for {@link dispatchPlugin}.
 */
interface DispatchPluginParams {
  /** Plugin name (the part after the `<cli>-` prefix). */
  name: string;
  /** Args to forward to the plugin. */
  args: readonly string[];
  /** The host CLI name (e.g. `tailor`). */
  cliName: string;
  /** Parent command path preceding the unknown subcommand, if any. */
  commandPath?: readonly string[] | undefined;
  /** Active profile name, if any. */
  profile?: string | undefined;
  /** Platform access that resolves the workspace and token the plugin receives. */
  deps: CliDeps;
}

/**
 * Build the plugin slug from the known command path plus the unknown name,
 * so `tailor tailordb erd` resolves `tailor-tailordb-erd`.
 * @param commandPath - Parent command path preceding the unknown subcommand
 * @param name - Unknown subcommand name
 * @returns The plugin slug
 */
function pluginSlug(commandPath: readonly string[] | undefined, name: string): string {
  return [...(commandPath ?? []), name].join("-");
}

/**
 * Resolve and execute a plugin, forwarding stdio and SIGTERM and propagating its exit code.
 * @param params - Dispatch parameters
 * @returns The plugin's exit code, or undefined when no matching plugin exists
 */
export async function dispatchPlugin(params: DispatchPluginParams): Promise<number | undefined> {
  const slug = pluginSlug(params.commandPath, params.name);
  const plugin = resolvePlugin(slug, params.cliName);
  if (!plugin) {
    return undefined;
  }

  const profile = explicitProfileFromArgs(params.args) ?? params.profile;
  try {
    loadEnvFilesFromArgv(params.args, KNOWN_PLUGIN_COMMON_ARGS_OPTIONS.get(slug));
  } catch {
    // The plugin loads the same files and reports a missing one itself.
  }
  const env = {
    ...process.env,
    ...(await buildPluginEnv({ profile, deps: params.deps })),
  };
  const { command, args, shell } = buildSpawnTarget(plugin.path, params.args);

  let child: ChildProcess | undefined;
  // Ctrl+C already reaches the plugin in the same process group; a second SIGINT would interrupt it.
  const ignoreInterrupt = () => {};
  const forwardTerminate = () => {
    child?.kill("SIGTERM");
  };
  process.on("SIGINT", ignoreInterrupt);
  process.on("SIGTERM", forwardTerminate);
  try {
    const running = spawn(command, args, { stdio: "inherit", env, shell });
    child = running;
    return await new Promise<number>((resolve) => {
      running.on("error", (error) => {
        logger.error(`Failed to run plugin "${params.cliName}-${slug}": ${error.message}`);
        resolve(1);
      });
      running.on("close", (code, signal) => {
        if (signal) {
          resolve(signalToExitCode(signal));
        } else {
          resolve(code ?? 0);
        }
      });
    });
  } finally {
    process.off("SIGINT", ignoreInterrupt);
    process.off("SIGTERM", forwardTerminate);
  }
}

/**
 * Dispatch a plugin, printing an install hint when the subcommand maps to a
 * known plugin package that is not installed.
 * @param params - Dispatch parameters
 * @returns The plugin's exit code (1 after an install hint), or undefined when
 * the subcommand matches no plugin and no known package
 */
export async function dispatchPluginWithInstallHint(
  params: DispatchPluginParams,
): Promise<number | undefined> {
  const exitCode = await dispatchPlugin(params);
  if (exitCode !== undefined) {
    return exitCode;
  }
  const knownPackage = KNOWN_PLUGIN_PACKAGES[pluginSlug(params.commandPath, params.name)];
  if (!knownPackage) {
    return undefined;
  }
  const fullCommand = [params.cliName, ...(params.commandPath ?? []), params.name].join(" ");
  logger.error(
    `"${fullCommand}" is provided by the ${knownPackage} CLI plugin, which is not installed.`,
  );
  logger.info(`Install it with: npm install -D ${knownPackage}`);
  return 1;
}
