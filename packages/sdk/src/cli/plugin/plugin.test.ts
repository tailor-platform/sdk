import * as fs from "node:fs";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { getOAuth2ClientId, getPlatformBaseUrl } from "#/cli/platform/client";
import { writePlatformConfig } from "#/cli/platform/context";
import { cliPluginPackages } from "#/cli/test-helpers/cli-plugin-packages";
import { tempPlatformConfigDirForTest } from "#/cli/test-helpers/platform-config-dir";
import {
  platformLoginForTest,
  testAccessToken,
  testProfileToken,
  testWorkspaceId,
} from "#/cli/test-helpers/platform-login";
import { logger } from "#/cli/ui/logger";
import {
  dispatchPlugin,
  dispatchPluginWithInstallHint,
  explicitProfileFromArgs,
  listPlugins,
  resolvePlugin,
} from "./plugin";
import type * as childProcess from "node:child_process";

type StoredUsers = Record<string, { email?: string }>;
type StoredProfiles = Parameters<typeof writePlatformConfig>[0]["profiles"];

/**
 * Store users with an email on record, and profiles, in a fresh config directory.
 * @param config - Users keyed as the config stores them, profiles, and the current user
 * @param config.users - Users, keyed by user ID or by `<platform URL>|<user ID>`
 * @param config.profiles - Profiles
 * @param config.currentUser - Current user
 */
function storeLogins(config: {
  users: StoredUsers;
  profiles: StoredProfiles;
  currentUser: string;
}) {
  tempPlatformConfigDirForTest();
  writePlatformConfig({
    version: 3,
    min_sdk_version: "2.0.0",
    users: Object.fromEntries(
      Object.entries(config.users).map(([key, user]) => [
        key,
        {
          storage: "file" as const,
          access_token: `token-of-${key}`,
          token_expires_at: "2099-12-31T00:00:00Z",
          ...user,
        },
      ]),
    ),
    profiles: config.profiles,
    current_user: config.currentUser,
  });
}

const spawnProbe = vi.hoisted(() => ({
  signalListenersAtSpawn: undefined as { term: number; int: number } | undefined,
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof childProcess>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof childProcess.spawn>) => {
      spawnProbe.signalListenersAtSpawn = {
        term: process.listenerCount("SIGTERM"),
        int: process.listenerCount("SIGINT"),
      };
      return actual.spawn(...args);
    },
  };
});

const isWindows = process.platform === "win32";
const CLI = "tailor-sdk";

/**
 * Create an executable fake plugin file.
 * @param dir - Directory to create the file in
 * @param name - File name
 * @returns Absolute path to the created file
 */
function writeExecutable(dir: string, name: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const full = path.join(dir, name);
  fs.writeFileSync(full, "#!/bin/sh\necho hi\n");
  if (!isWindows) fs.chmodSync(full, 0o755);
  return full;
}

describe("resolvePlugin / listPlugins", () => {
  let tempDir: string;
  let originalCwd: string;
  let originalPath: string | undefined;

  beforeEach(() => {
    tempDir = tempDirForTest("tailor-plugin-");
    originalCwd = process.cwd();
    originalPath = process.env.PATH;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    process.env.PATH = originalPath;
  });

  test("resolves a plugin from the nearest node_modules/.bin", () => {
    const project = path.join(tempDir, "project");
    const binDir = path.join(project, "node_modules", ".bin");
    const exe = writeExecutable(binDir, `${CLI}-hello`);
    process.chdir(project);
    process.env.PATH = "";

    const resolved = resolvePlugin("hello", CLI);
    expect(resolved).toEqual({ name: "hello", path: exe, source: "node_modules" });
  });

  test("resolves a plugin from PATH when not in node_modules", () => {
    const project = path.join(tempDir, "project");
    fs.mkdirSync(project, { recursive: true });
    const pathDir = path.join(tempDir, "bin");
    const exe = writeExecutable(pathDir, `${CLI}-frompath`);
    process.chdir(project);
    process.env.PATH = pathDir;

    const resolved = resolvePlugin("frompath", CLI);
    expect(resolved).toEqual({ name: "frompath", path: exe, source: "path" });
  });

  test("prefers node_modules/.bin over PATH on collision", () => {
    const project = path.join(tempDir, "project");
    const binDir = path.join(project, "node_modules", ".bin");
    const nmExe = writeExecutable(binDir, `${CLI}-dup`);
    const pathDir = path.join(tempDir, "bin");
    writeExecutable(pathDir, `${CLI}-dup`);
    process.chdir(project);
    process.env.PATH = pathDir;

    const resolved = resolvePlugin("dup", CLI);
    expect(resolved?.source).toBe("node_modules");
    expect(resolved?.path).toBe(nmExe);
  });

  test("returns null when no matching plugin exists", () => {
    const project = path.join(tempDir, "project");
    fs.mkdirSync(project, { recursive: true });
    process.chdir(project);
    process.env.PATH = "";

    expect(resolvePlugin("missing", CLI)).toBeNull();
  });

  test("rejects names containing path separators or NUL", () => {
    // A traversal-shaped name must never resolve, even if such a file exists.
    const binDir = path.join(tempDir, "project", "node_modules", ".bin");
    writeExecutable(binDir, `${CLI}-evil`);
    process.chdir(path.join(tempDir, "project"));
    process.env.PATH = "";

    expect(resolvePlugin("../evil", CLI)).toBeNull();
    expect(resolvePlugin("a/b", CLI)).toBeNull();
    expect(resolvePlugin("a\\b", CLI)).toBeNull();
    expect(resolvePlugin("a\0b", CLI)).toBeNull();
  });

  test("lists discovered plugins, deduping by name with node_modules precedence", () => {
    const project = path.join(tempDir, "project");
    const binDir = path.join(project, "node_modules", ".bin");
    writeExecutable(binDir, `${CLI}-alpha`);
    writeExecutable(binDir, `${CLI}-dup`);
    const pathDir = path.join(tempDir, "bin");
    writeExecutable(pathDir, `${CLI}-beta`);
    writeExecutable(pathDir, `${CLI}-dup`);
    // A non-plugin executable must be ignored.
    writeExecutable(pathDir, "unrelated-tool");
    process.chdir(project);
    process.env.PATH = pathDir;

    const plugins = listPlugins(CLI);
    const byName = Object.fromEntries(plugins.map((p) => [p.name, p]));

    expect(Object.keys(byName).toSorted()).toEqual(["alpha", "beta", "dup"]);
    expect(byName.alpha?.source).toBe("node_modules");
    expect(byName.beta?.source).toBe("path");
    expect(byName.dup?.source).toBe("node_modules");
  });
});

/**
 * Write an executable node plugin that dumps its env and forwarded argv to
 * `outFile` as JSON, then exits with `exitCode`.
 * @param dir - Directory to create the plugin in
 * @param name - Plugin file name
 * @param outFile - Path the plugin writes its captured context to
 * @param exitCode - Exit code the plugin terminates with
 * @returns Absolute path to the created plugin
 */
function writeCapturePlugin(dir: string, name: string, outFile: string, exitCode = 0): string {
  fs.mkdirSync(dir, { recursive: true });
  const jsBody = `const fs = require("node:fs");
fs.writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ env: process.env, argv: process.argv.slice(2) }));
process.exit(${exitCode});
`;
  if (isWindows) {
    // Windows can't execute a shebang script directly, so ship a `.cmd` wrapper
    // that runs Node (by absolute path, so PATH need not contain node) on a
    // companion `.js` file. This exercises the `.cmd` dispatch branch.
    const jsPath = path.join(dir, `${name}.js`);
    fs.writeFileSync(jsPath, jsBody);
    const cmdPath = path.join(dir, `${name}.cmd`);
    fs.writeFileSync(cmdPath, `@"${process.execPath}" "${jsPath}" %*\r\n`);
    return cmdPath;
  }
  const full = path.join(dir, name);
  fs.writeFileSync(full, `#!${process.execPath}\n${jsBody}`);
  fs.chmodSync(full, 0o755);
  return full;
}

// Context vars that may be present in the ambient environment; cleared so the
// dispatched child only sees what buildPluginEnv injects.
const CONTEXT_ENV_KEYS = [
  "TAILOR_PLATFORM_TOKEN",
  "TAILOR_PLATFORM_URL",
  "TAILOR_PLATFORM_WORKSPACE_ID",
  "TAILOR_PLATFORM_USER",
  "TAILOR_CONFIG_PATH",
  "TAILOR_PLATFORM_PROFILE",
] as const;

describe("dispatchPlugin", () => {
  const otherWorkspaceId = "22222222-2222-4222-8222-222222222222";
  let tempDir: string;
  let originalCwd: string;
  let originalPath: string | undefined;
  let originalContextEnv: Record<string, string | undefined>;
  let outFile: string;

  beforeEach(() => {
    tempDir = tempDirForTest("tailor-dispatch-");
    originalCwd = process.cwd();
    originalPath = process.env.PATH;
    originalContextEnv = Object.fromEntries(CONTEXT_ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of CONTEXT_ENV_KEYS) delete process.env[k];
    outFile = path.join(tempDir, "capture.json");
  });

  afterEach(() => {
    process.chdir(originalCwd);
    process.env.PATH = originalPath;
    for (const [k, v] of Object.entries(originalContextEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    vi.clearAllMocks();
  });

  /**
   * Read the JSON context captured by the dispatched plugin.
   * @returns The plugin's env and forwarded argv
   */
  function readCapture(): { env: Record<string, string>; argv: string[] } {
    return JSON.parse(fs.readFileSync(outFile, "utf-8"));
  }

  test("forwards args and injects the resolved platform context", async () => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    fs.writeFileSync(path.join(project, "tailor.config.ts"), "");
    process.chdir(project);
    process.env.PATH = "";

    const code = await dispatchPlugin({
      name: "hello",
      args: ["world", "--loud"],
      cliName: CLI,
    });

    expect(code).toBe(0);
    const { env, argv } = readCapture();
    expect(argv).toEqual(["world", "--loud"]);
    expect(env.TAILOR_PLATFORM_URL).toBe(getPlatformBaseUrl());
    expect(env.TAILOR_PLATFORM_OAUTH2_CLIENT_ID).toBe(getOAuth2ClientId());
    expect(env.TAILOR_PLATFORM_TOKEN).toBe(testAccessToken);
    expect(env.TAILOR_PLATFORM_WORKSPACE_ID).toBe(testWorkspaceId);
    expect(env.TAILOR_PLATFORM_USER).toBe("tester@example.com");
    expect(path.normalize(env.TAILOR_CONFIG_PATH ?? "")).toBe(
      path.join(process.cwd(), "tailor.config.ts"),
    );
    expect(env.TAILOR_BIN).toBeTruthy();
    expect(env.TAILOR_VERSION).toBeTruthy();
  });

  test("injects the active profile's platform URL, OAuth client, and user", async () => {
    storeLogins({
      users: {
        u1: { email: "me@example.com" },
        "https://api.staging.example.com|sub-staging": { email: "staging@example.com" },
      },
      profiles: {
        staging: {
          user: "sub-staging",
          workspace_id: testWorkspaceId,
          platform_url: "https://api.staging.example.com",
          oauth2_client_id: "cpoc_staging",
        },
      },
      currentUser: "u1",
    });
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    process.chdir(project);
    process.env.PATH = "";

    const code = await dispatchPlugin({
      name: "hello",
      args: [],
      cliName: CLI,
      profile: "staging",
    });

    expect(code).toBe(0);
    const { env } = readCapture();
    expect(env.TAILOR_PLATFORM_URL).toBe("https://api.staging.example.com");
    expect(env.TAILOR_PLATFORM_OAUTH2_CLIENT_ID).toBe("cpoc_staging");
    expect(env.TAILOR_PLATFORM_USER).toBe("staging@example.com");
  });

  test("injects the user ID when the profile's user has only an unscoped entry and its platform differs from TAILOR_PLATFORM_URL or the default", async () => {
    storeLogins({
      users: { u1: { email: "me@example.com" } },
      profiles: {
        staging: {
          user: "u1",
          workspace_id: testWorkspaceId,
          platform_url: "https://api.staging.example.com",
        },
      },
      currentUser: "u1",
    });
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    process.chdir(project);
    process.env.PATH = "";

    const code = await dispatchPlugin({
      name: "hello",
      args: [],
      cliName: CLI,
      profile: "staging",
    });

    expect(code).toBe(0);
    expect(readCapture().env.TAILOR_PLATFORM_USER).toBe("u1");
  });

  test("injects the email of the current user on the platform TAILOR_PLATFORM_URL selects", async () => {
    process.env.TAILOR_PLATFORM_URL = "https://api.env.example.com";
    storeLogins({
      users: { "https://api.env.example.com|sub-env": { email: "env@example.com" } },
      profiles: {},
      currentUser: "sub-env",
    });
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    process.chdir(project);
    process.env.PATH = "";

    const code = await dispatchPlugin({ name: "hello", args: [], cliName: CLI });

    expect(code).toBe(0);
    expect(readCapture().env.TAILOR_PLATFORM_USER).toBe("env@example.com");
  });

  test("resolves injected context from an explicit --profile in forwarded args", async () => {
    platformLoginForTest({
      profiles: {
        staging: { workspaceId: testWorkspaceId },
        prod: { workspaceId: otherWorkspaceId },
      },
    });
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    process.chdir(project);
    process.env.PATH = "";

    const code = await dispatchPlugin({
      name: "hello",
      args: ["deploy", "--profile", "staging"],
      cliName: CLI,
      profile: "prod",
    });

    expect(code).toBe(0);
    const { env } = readCapture();
    expect(env.TAILOR_PLATFORM_TOKEN).toBe(testProfileToken("staging"));
    expect(env.TAILOR_PLATFORM_WORKSPACE_ID).toBe(testWorkspaceId);
  });

  test("leaves TAILOR_PLATFORM_WORKSPACE_ID to the plugin when --profile is for another workspace", async () => {
    platformLoginForTest({
      workspaceId: otherWorkspaceId,
      profiles: { staging: { workspaceId: testWorkspaceId } },
    });
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    process.chdir(project);
    process.env.PATH = "";

    const args = ["deploy", "--profile", "staging"];
    expect(await dispatchPlugin({ name: "hello", args, cliName: CLI })).toBe(0);

    const { env } = readCapture();
    expect(env.TAILOR_PLATFORM_TOKEN).toBe(testProfileToken("staging"));
    expect(env.TAILOR_PLATFORM_WORKSPACE_ID).toBe(otherWorkspaceId);
  });

  test("injects platform context alongside a forwarded env file, resolved after loading it", async () => {
    platformLoginForTest();
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    process.chdir(project);
    process.env.PATH = "";
    // Node itself also parses --env-file after the script path
    // (https://github.com/nodejs/node/issues/54232), so the file must exist for
    // the capture plugin process to start.
    fs.writeFileSync(
      path.join(project, ".env.staging"),
      `TAILOR_PLATFORM_WORKSPACE_ID=${testWorkspaceId}\nTAILOR_PLATFORM_URL=https://api.env.example.com`,
    );

    const code = await dispatchPlugin({
      name: "hello",
      args: ["deploy", "--env-file", ".env.staging"],
      cliName: CLI,
    });

    expect(code).toBe(0);
    const { env } = readCapture();
    expect(env.TAILOR_PLATFORM_WORKSPACE_ID).toBe(testWorkspaceId);
    expect(env.TAILOR_PLATFORM_TOKEN).toBe(testAccessToken);
    expect(env.TAILOR_PLATFORM_USER).toBe("tester@example.com");
    expect(env.TAILOR_PLATFORM_URL).toBe("https://api.env.example.com");
    expect(env.TAILOR_PLATFORM_OAUTH2_CLIENT_ID).toBe(getOAuth2ClientId());
  });

  test("resolves the user from the profile a forwarded env file selects", async () => {
    platformLoginForTest({ profiles: { staging: { workspaceId: testWorkspaceId } } });
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    process.chdir(project);
    process.env.PATH = "";
    fs.writeFileSync(path.join(project, ".env.staging"), "TAILOR_PLATFORM_PROFILE=staging");

    const code = await dispatchPlugin({
      name: "hello",
      args: ["--env-file", ".env.staging", "deploy"],
      cliName: CLI,
    });

    expect(code).toBe(0);
    expect(readCapture().env.TAILOR_PLATFORM_USER).toBe("staging@example.com");
  });

  test("omits the user when the token comes from TAILOR_PLATFORM_TOKEN", async () => {
    platformLoginForTest({ envToken: "env-token" });
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    process.chdir(project);
    process.env.PATH = "";

    const code = await dispatchPlugin({ name: "hello", args: [], cliName: CLI });

    expect(code).toBe(0);
    const { env } = readCapture();
    expect(env.TAILOR_PLATFORM_TOKEN).toBe("env-token");
    expect(env.TAILOR_PLATFORM_USER).toBeUndefined();
  });

  test("injects the config path a forwarded env file sets, leaving a missing one to the plugin", async () => {
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    process.chdir(project);
    process.env.PATH = "";
    fs.writeFileSync(path.join(project, ".env.staging"), "TAILOR_CONFIG_PATH=env/tailor.config.ts");

    const code = await dispatchPlugin({
      name: "hello",
      args: ["deploy", "-e", ".env.staging", "-e", ".env.missing"],
      cliName: CLI,
    });

    expect(code).toBe(0);
    expect(readCapture().env.TAILOR_CONFIG_PATH).toBe("env/tailor.config.ts");
  });

  test("reads an env file bundled after the seed plugin's -v alias", async () => {
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-seed`, outFile);
    process.chdir(project);
    process.env.PATH = "";
    fs.writeFileSync(path.join(project, ".env.staging"), "TAILOR_CONFIG_PATH=env/tailor.config.ts");

    const code = await dispatchPlugin({
      name: "seed",
      args: ["validate", "-ve", ".env.staging"],
      cliName: CLI,
    });

    expect(code).toBe(0);
    expect(readCapture().env.TAILOR_CONFIG_PATH).toBe("env/tailor.config.ts");
  });

  // `main.ts` hands the host-consumed tokens to `dispatchPlugin` already
  // concatenated ahead of the post-name args, so the flags reaching the two
  // consumers here are whatever position the user typed them in. The end-to-end
  // concatenation is pinned in `main.test.ts`, which does not run on Windows.
  test("honors a leading env-file flag that was typed before the plugin name", async () => {
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    process.chdir(project);
    process.env.PATH = "";
    fs.writeFileSync(path.join(project, ".env.staging"), "TAILOR_CONFIG_PATH=env/tailor.config.ts");

    const code = await dispatchPlugin({
      name: "hello",
      args: ["--env-file", ".env.staging", "deploy"],
      cliName: CLI,
    });

    expect(code).toBe(0);
    const { env, argv } = readCapture();
    expect(argv).toEqual(["--env-file", ".env.staging", "deploy"]);
    expect(env.TAILOR_CONFIG_PATH).toBe("env/tailor.config.ts");
  });

  test("resolves the last profile when one was typed before the plugin name and one after", async () => {
    platformLoginForTest({
      profiles: {
        first: { workspaceId: otherWorkspaceId },
        second: { workspaceId: testWorkspaceId },
      },
    });
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    process.chdir(project);
    process.env.PATH = "";

    const code = await dispatchPlugin({
      name: "hello",
      args: ["--profile", "first", "deploy", "--profile", "second"],
      cliName: CLI,
    });

    expect(code).toBe(0);
    const { env } = readCapture();
    expect(env.TAILOR_PLATFORM_TOKEN).toBe(testProfileToken("second"));
    expect(env.TAILOR_PLATFORM_WORKSPACE_ID).toBe(testWorkspaceId);
  });

  test("injects platform context when the --env-file-if-exists file is missing", async () => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    process.chdir(project);
    process.env.PATH = "";

    const code = await dispatchPlugin({
      name: "hello",
      args: ["deploy", "--env-file-if-exists", ".env.missing"],
      cliName: CLI,
    });

    expect(code).toBe(0);
    const { env } = readCapture();
    expect(env.TAILOR_PLATFORM_TOKEN).toBe(testAccessToken);
    expect(env.TAILOR_PLATFORM_WORKSPACE_ID).toBe(testWorkspaceId);
    expect(env.TAILOR_PLATFORM_URL).toBe(getPlatformBaseUrl());
  });

  test("omits best-effort context when it cannot be resolved but still dispatches", async () => {
    tempPlatformConfigDirForTest();
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    process.chdir(project);
    process.env.PATH = "";

    const code = await dispatchPlugin({ name: "hello", args: [], cliName: CLI });

    expect(code).toBe(0);
    const { env } = readCapture();
    expect(env.TAILOR_PLATFORM_TOKEN).toBeUndefined();
    expect(env.TAILOR_PLATFORM_WORKSPACE_ID).toBeUndefined();
    expect(env.TAILOR_PLATFORM_USER).toBeUndefined();
    expect(env.TAILOR_PLATFORM_URL).toBe(getPlatformBaseUrl());
  });

  test("builds the plugin slug from the command path for nested dispatch", async () => {
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-tailordb-erd`, outFile);
    process.chdir(project);
    process.env.PATH = "";

    const code = await dispatchPlugin({
      commandPath: ["tailordb"],
      name: "erd",
      args: ["export"],
      cliName: CLI,
    });

    expect(code).toBe(0);
    expect(readCapture().argv).toEqual(["export"]);
  });

  test("propagates a non-zero exit code", async () => {
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-boom`, outFile, 3);
    process.chdir(project);
    process.env.PATH = "";

    const code = await dispatchPlugin({ name: "boom", args: [], cliName: CLI });
    expect(code).toBe(3);
  });

  test("handles SIGINT and SIGTERM before the plugin starts", async () => {
    const project = path.join(tempDir, "project");
    writeCapturePlugin(path.join(project, "node_modules", ".bin"), `${CLI}-hello`, outFile);
    process.chdir(project);
    process.env.PATH = "";
    const before = {
      term: process.listenerCount("SIGTERM"),
      int: process.listenerCount("SIGINT"),
    };

    await dispatchPlugin({ name: "hello", args: [], cliName: CLI });

    expect(spawnProbe.signalListenersAtSpawn).toEqual({
      term: before.term + 1,
      int: before.int + 1,
    });
  });

  test("returns undefined when no matching plugin exists", async () => {
    const project = path.join(tempDir, "project");
    fs.mkdirSync(project, { recursive: true });
    process.chdir(project);
    process.env.PATH = "";

    expect(await dispatchPlugin({ name: "missing", args: [], cliName: CLI })).toBeUndefined();
  });
});

describe("dispatchPluginWithInstallHint", () => {
  let tempDir: string;
  let originalCwd: string;
  let originalPath: string | undefined;

  beforeEach(() => {
    tempDir = tempDirForTest("tailor-hint-");
    originalCwd = process.cwd();
    originalPath = process.env.PATH;
    const project = path.join(tempDir, "project");
    fs.mkdirSync(project, { recursive: true });
    process.chdir(project);
    process.env.PATH = "";
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    process.env.PATH = originalPath;
  });

  test("prints an install hint when a known plugin package is not installed", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});

    const code = await dispatchPluginWithInstallHint({
      commandPath: ["tailordb"],
      name: "erd",
      args: ["export"],
      cliName: CLI,
    });

    expect(code).toBe(1);
    expect(errorSpy).toHaveBeenCalledWith(
      `"${CLI} tailordb erd" is provided by the @tailor-platform/sdk-plugin-tailordb-erd CLI plugin, which is not installed.`,
    );
    expect(infoSpy).toHaveBeenCalledWith(
      "Install it with: npm install -D @tailor-platform/sdk-plugin-tailordb-erd",
    );
  });

  test.each(cliPluginPackages().map(({ slug, name }) => [slug, name]))(
    "prints an install hint naming the package of the %s plugin in this repository",
    async (slug, name) => {
      vi.spyOn(logger, "error").mockImplementation(() => {});
      const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});

      const code = await dispatchPluginWithInstallHint({ name: slug, args: [], cliName: CLI });

      expect(code).toBe(1);
      expect(infoSpy).toHaveBeenCalledWith(`Install it with: npm install -D ${name}`);
    },
  );

  test("returns undefined for an unknown subcommand with no known package", async () => {
    const errorSpy = vi.spyOn(logger, "error").mockImplementation(() => {});
    const infoSpy = vi.spyOn(logger, "info").mockImplementation(() => {});

    const code = await dispatchPluginWithInstallHint({
      commandPath: [],
      name: "missing",
      args: [],
      cliName: CLI,
    });

    expect(code).toBeUndefined();
    expect(errorSpy).not.toHaveBeenCalled();
    expect(infoSpy).not.toHaveBeenCalled();
  });
});

describe("explicitProfileFromArgs", () => {
  test.each([
    [["deploy", "--profile", "staging"], "staging"],
    [["deploy", "-p", "staging"], "staging"],
    [["deploy", "--profile=staging"], "staging"],
    [["deploy", "-p=staging"], "staging"],
    [["--profile", "a", "deploy", "--profile", "b"], "b"],
    [["deploy"], undefined],
    [["deploy", "--profile"], undefined],
    [["deploy", "--profile", "--json"], undefined],
    [["deploy", "--", "--profile", "staging"], undefined],
    [["-pstaging", "deploy"], "staging"],
    [["-jp", "staging", "deploy"], "staging"],
    [["-jpstaging", "deploy"], "staging"],
    [["deploy", "--profile="], undefined],
  ])("extracts profile from %j", (args, expected) => {
    expect(explicitProfileFromArgs(args)).toBe(expected);
  });

  test("reads a profile bundled after the plugin's verbose alias", () => {
    expect(explicitProfileFromArgs(["-vp", "staging"], { verboseAlias: "v" })).toBe("staging");
    expect(explicitProfileFromArgs(["-vp", "staging"])).toBeUndefined();
  });
});
