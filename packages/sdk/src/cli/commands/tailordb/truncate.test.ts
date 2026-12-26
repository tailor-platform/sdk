import { runCommand } from "@politty/zod";
import { describe, test, expect, vi, aroundEach, onTestFinished } from "vitest";
import { captureStderr, captureStdoutStream } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { truncateCommand, truncateWith, type TruncateOptions } from "./truncate";
import type * as LoggerModule from "#/cli/ui/logger";

const client = mockOperatorClient({
  truncateTailorDBType: {},
  truncateTailorDBTypes: {},
  listTailorDBTypes: async ({ namespaceName }) => ({
    tailordbTypes: namespaceName === "tailordb" ? [{ name: "User" }, { name: "Order" }] : [],
    nextPageToken: "",
  }),
});

// Mock dependencies

vi.mock("#/cli/config/config-loader", () => ({
  loadConfigFile: vi.fn().mockResolvedValue({
    kind: "config",
    plugins: [],
    config: {
      db: {
        tailordb: { files: ["./tailordb/*.ts"] },
        anotherdb: { files: ["./anotherdb/*.ts"] },
      },
    },
  }),
}));

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
  styles: {
    dim: vi.fn((s: string) => s),
  },
  symbols: {},
}));

vi.mock("#/cli/ui/prompt", () => ({
  canPrompt: vi.fn(() => true),
  prompt: {
    confirm: vi.fn().mockResolvedValue(true),
    text: vi.fn().mockResolvedValue(""),
  },
}));

const PRINTING_METHODS = ["info", "success", "warn", "error", "log", "newline", "out"] as const;

async function printThroughRealLogger(): Promise<void> {
  const { logger: real } = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  for (const method of PRINTING_METHODS) {
    vi.mocked(logger[method]).mockImplementation(real[method].bind(real) as never);
  }
  onTestFinished(() => {
    for (const method of PRINTING_METHODS) vi.mocked(logger[method]).mockReset();
  });
}

describe("truncate command", () => {
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    // Re-setup default mock behavior after clearAllMocks
    const { prompt } = await import("#/cli/ui/prompt");
    vi.mocked(prompt.confirm).mockResolvedValue(true);
    platformLoginForTest({ workspaceId: testWorkspaceId });
    deps = fakeCliDeps({ client });
    await runTest();
    vi.restoreAllMocks();
  });

  describe("argument validation", () => {
    const mutuallyExclusiveError =
      "`all` / `--all` truncates every table, so it takes neither `namespace` / `--namespace` nor `tables` / table names.";

    test.each<[string, TruncateOptions, string]>([
      [
        "no options are specified",
        {},
        "Please specify one of: `all` / `--all`, `namespace` / `--namespace`, or `tables` / table names.",
      ],
      [
        "--all is specified with --namespace",
        { all: true, namespace: "tailordb" },
        mutuallyExclusiveError,
      ],
      [
        "--all is specified with table names",
        { all: true, tables: ["User"] },
        mutuallyExclusiveError,
      ],
      [
        "all three options are specified",
        { all: true, namespace: "tailordb", tables: ["User"] },
        mutuallyExclusiveError,
      ],
    ])("throws error when %s", async (_, options, message) => {
      await expect(truncateWith(deps, options)).rejects.toThrow(message);
    });

    test("rejects table names split between --tables and positional arguments", async () => {
      const result = await runCommand(truncateCommand, ["--tables", "User", "Order", "--yes"], {
        deps,
      });

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain("Order");
      expect(deps.initOperatorClient).not.toHaveBeenCalled();
    });
  });

  describe("confirmation through the command", () => {
    test.each<[string, string[], "truncateTailorDBTypes" | "truncateTailorDBType", string]>([
      [
        "--all",
        ["--all"],
        "truncateTailorDBTypes",
        "This will truncate ALL tables in the following owned namespaces (external namespaces are excluded): tailordb, anotherdb. Continue?",
      ],
      [
        "--namespace",
        ["--namespace", "tailordb"],
        "truncateTailorDBTypes",
        'This will truncate ALL tables in namespace "tailordb". Continue?',
      ],
      [
        "table names",
        ["User"],
        "truncateTailorDBType",
        "This will truncate the following tables: User. Continue?",
      ],
    ])("truncates after the prompt is accepted for %s", async (_, argv, rpc, message) => {
      const { prompt } = await import("#/cli/ui/prompt");
      vi.mocked(prompt.confirm).mockResolvedValue(true);
      client[rpc].mockClear();

      const result = await runCommand(truncateCommand, argv, { deps });

      expect(result.success).toBe(true);
      expect(prompt.confirm).toHaveBeenCalledExactlyOnceWith({ message, default: false });
      expect(client[rpc]).toHaveBeenCalledWith(
        expect.objectContaining({ namespaceName: "tailordb" }),
      );
    });
  });

  describe("a typed profile for another workspace than TAILOR_PLATFORM_WORKSPACE_ID", () => {
    const stagingWorkspaceId = "22222222-2222-4222-8222-222222222222";

    test.each([
      { profile: "staging", code: "PROFILE_WORKSPACE_CONFLICT" },
      { profile: "stagng", envToken: "env-token", code: "PROFILE_NOT_FOUND" },
    ])("stops --profile $profile before any request", async ({ profile, envToken, code }) => {
      platformLoginForTest({
        workspaceId: testWorkspaceId,
        profiles: { staging: { workspaceId: stagingWorkspaceId } },
        envToken,
      });
      client.truncateTailorDBTypes.mockClear();

      const result = await runCommand(truncateCommand, ["--all", "-yp", profile], { deps });

      expect(result.error).toMatchObject({ code });
      expect(client.truncateTailorDBTypes).not.toHaveBeenCalled();
    });

    test("truncates the workspace of -w bundled with another flag", async () => {
      platformLoginForTest({
        workspaceId: testWorkspaceId,
        profiles: { staging: { workspaceId: stagingWorkspaceId } },
      });
      client.truncateTailorDBTypes.mockClear();

      const argv = ["-n", "tailordb", "-yw", testWorkspaceId, "-p", "staging"];
      const result = await runCommand(truncateCommand, argv, { deps });

      expect(result.success).toBe(true);
      expect(client.truncateTailorDBTypes).toHaveBeenCalledExactlyOnceWith({
        workspaceId: testWorkspaceId,
        namespaceName: "tailordb",
      });
    });
  });

  describe("success lines through the command", () => {
    test.each<[string, string[], string[]]>([
      [
        "--all",
        ["--all"],
        [
          'Truncated all tables in namespace "tailordb"',
          'Truncated all tables in namespace "anotherdb"',
          "Truncated all tables in all owned namespaces",
        ],
      ],
      [
        "--namespace",
        ["--namespace", "tailordb"],
        ['Truncated all tables in namespace "tailordb"'],
      ],
      [
        "table names",
        ["User", "Order"],
        [
          'Truncated table "User" in namespace "tailordb"',
          'Truncated table "Order" in namespace "tailordb"',
        ],
      ],
    ])("prints what was truncated for %s", async (_, argv, lines) => {
      const result = await runCommand(truncateCommand, [...argv, "--yes"], { deps });

      expect(result.success).toBe(true);
      expect(vi.mocked(logger.success).mock.calls).toEqual(lines.map((line) => [line]));
    });
  });

  describe("truncate() as a core", () => {
    test.each<[string, TruncateOptions]>([
      ["all", { all: true }],
      ["namespace", { namespace: "tailordb" }],
      ["tables", { tables: ["User", "Order"] }],
    ])("asks nothing and prints nothing for %s", async (_, options) => {
      const { prompt } = await import("#/cli/ui/prompt");
      await printThroughRealLogger();
      using stdout = captureStdoutStream();
      using stderr = captureStderr();

      const result = await truncateWith(deps, options);

      expect(result.changed).toBe(true);
      expect(prompt.confirm).not.toHaveBeenCalled();
      expect(stdout.output).toBe("");
      expect(stderr.output).toBe("");
    });
  });

  describe("declined confirmation", () => {
    test.each<[string, string[]]>([
      ["--all", ["--all"]],
      ["--namespace", ["--namespace", "tailordb"]],
      ["table names", ["User"]],
    ])("fails without truncating for %s", async (_, argv) => {
      const { prompt } = await import("#/cli/ui/prompt");
      vi.mocked(prompt.confirm).mockResolvedValue(false);
      client.truncateTailorDBTypes.mockClear();
      client.truncateTailorDBType.mockClear();

      const result = await runCommand(truncateCommand, argv, { deps });

      expect(prompt.confirm).toHaveBeenCalledWith(expect.objectContaining({ default: false }));
      expect(result.error).toMatchObject({ code: "TRUNCATE_CANCELLED" });

      expect(client.truncateTailorDBTypes).not.toHaveBeenCalled();
      expect(client.truncateTailorDBType).not.toHaveBeenCalled();
    });
  });

  describe("truncate with --all flag", () => {
    test("truncates all namespaces and returns them", async () => {
      const result = await truncateWith(deps, { all: true });

      expect(result).toEqual({
        changed: true,
        workspaceId: testWorkspaceId,
        namespaces: ["tailordb", "anotherdb"],
        tables: [],
      });
      expect(client.truncateTailorDBTypes).toHaveBeenCalledTimes(2);
      expect(client.truncateTailorDBTypes).toHaveBeenCalledWith({
        workspaceId: testWorkspaceId,
        namespaceName: "tailordb",
      });
      expect(client.truncateTailorDBTypes).toHaveBeenCalledWith({
        workspaceId: testWorkspaceId,
        namespaceName: "anotherdb",
      });
    });

    test("truncates every namespace when onProgress throws, and warns about it", async () => {
      await truncateWith(deps, {
        all: true,
        onProgress: () => {
          throw new Error("listener failed");
        },
      });

      expect(client.truncateTailorDBTypes).toHaveBeenCalledTimes(2);
      expect(logger.warn).toHaveBeenCalledWith("A progress listener failed: listener failed");
    });

    test("excludes external namespaces", async () => {
      const { loadConfigFile } = await import("#/cli/config/config-loader");
      vi.mocked(loadConfigFile).mockResolvedValueOnce({
        kind: "config",
        plugins: [],
        config: {
          db: {
            owned: { files: ["./owned/*.ts"] },
            "shared-db": { external: true },
          },
        },
      } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);

      await truncateWith(deps, { all: true });

      expect(client.truncateTailorDBTypes).toHaveBeenCalledTimes(1);
      expect(client.truncateTailorDBTypes).toHaveBeenCalledWith({
        workspaceId: testWorkspaceId,
        namespaceName: "owned",
      });
    });

    test("warns and returns when only external namespaces exist", async () => {
      const { loadConfigFile } = await import("#/cli/config/config-loader");
      vi.mocked(loadConfigFile).mockResolvedValueOnce({
        kind: "config",
        plugins: [],
        config: {
          db: {
            "shared-db": { external: true },
          },
        },
      } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);

      await truncateWith(deps, { all: true });

      expect(client.truncateTailorDBTypes).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith("No namespaces found in config file.");
    });
  });

  describe("truncate with --namespace flag", () => {
    test("truncates all tables in specified namespace", async () => {
      await truncateWith(deps, { namespace: "tailordb" });

      expect(client.truncateTailorDBTypes).toHaveBeenCalledTimes(1);
      expect(client.truncateTailorDBTypes).toHaveBeenCalledWith({
        workspaceId: testWorkspaceId,
        namespaceName: "tailordb",
      });
    });

    test("throws error when namespace not found in config", async () => {
      await expect(truncateWith(deps, { namespace: "nonexistent" })).rejects.toThrow(
        'Namespace "nonexistent" not found in config. Available owned namespaces (external namespaces are excluded): tailordb, anotherdb',
      );
    });

    test("rejects external namespaces with a dedicated error", async () => {
      const { loadConfigFile } = await import("#/cli/config/config-loader");
      vi.mocked(loadConfigFile).mockResolvedValueOnce({
        kind: "config",
        plugins: [],
        config: {
          db: {
            owned: { files: ["./owned/*.ts"] },
            "shared-db": { external: true },
          },
        },
      } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);

      await expect(truncateWith(deps, { namespace: "shared-db" })).rejects.toMatchObject({
        code: "TAILORDB_NAMESPACE_EXTERNAL",
        message:
          'Namespace "shared-db" is declared as external in this app\'s config and cannot be truncated from here.',
        suggestion: "Run truncate from the app that owns the namespace.",
      });
    });
  });

  describe("truncate with table names", () => {
    test.each<[string, string[]]>([
      ["truncates a single table", ["User"]],
      ["truncates multiple tables", ["User", "Order"]],
    ])("%s", async (_, names) => {
      await truncateWith(deps, { tables: names });

      expect(client.truncateTailorDBType).toHaveBeenCalledTimes(names.length);
      for (const tailordbTypeName of names) {
        expect(client.truncateTailorDBType).toHaveBeenCalledWith({
          workspaceId: testWorkspaceId,
          namespaceName: "tailordb",
          tailordbTypeName,
        });
      }
    });

    test("throws error when table not found in any namespace", async () => {
      deps.initOperatorClient.mockResolvedValueOnce(
        mockOperatorClient({
          truncateTailorDBType: {},
          truncateTailorDBTypes: {},
          listTailorDBTypes: {
            tailordbTypes: [],
            nextPageToken: "",
          },
        }),
      );

      await expect(truncateWith(deps, { tables: ["NonExistentType"] })).rejects.toThrow(
        "The following tables were not found in any namespace: NonExistentType",
      );
    });

    test("does not truncate when listing a namespace's tables fails", async () => {
      const listError = new Error("list failed");
      const client = mockOperatorClient({
        truncateTailorDBType: {},
        truncateTailorDBTypes: {},
        listTailorDBTypes: {},
      });
      client.listTailorDBTypes
        .mockRejectedValueOnce(listError)
        .mockResolvedValueOnce({ tailordbTypes: [{ name: "User" }], nextPageToken: "" });
      deps.initOperatorClient.mockResolvedValueOnce(client);

      await expect(truncateWith(deps, { tables: ["User"] })).rejects.toBe(listError);
      expect(client.truncateTailorDBType).not.toHaveBeenCalled();
    });
  });

  describe("JSON output", () => {
    test.each<[string, string[], object]>([
      ["every owned namespace", ["--all"], { namespaces: ["tailordb", "anotherdb"], tables: [] }],
      ["one namespace", ["--namespace", "tailordb"], { namespaces: ["tailordb"], tables: [] }],
      [
        "named tables",
        ["User", "Order"],
        {
          namespaces: [],
          tables: [
            { namespace: "tailordb", name: "User" },
            { namespace: "tailordb", name: "Order" },
          ],
        },
      ],
      [
        "tables given by option name",
        ["--tables", "User", "--tables", "Order"],
        {
          namespaces: [],
          tables: [
            { namespace: "tailordb", name: "User" },
            { namespace: "tailordb", name: "Order" },
          ],
        },
      ],
    ])("prints what was truncated for %s", async (_, argv, truncated) => {
      deps.initOperatorClient.mockResolvedValueOnce(
        mockOperatorClient({
          truncateTailorDBType: {},
          truncateTailorDBTypes: {},
          listTailorDBTypes: async ({ namespaceName }) => ({
            tailordbTypes:
              namespaceName === "tailordb" ? [{ name: "User" }, { name: "Order" }] : [],
            nextPageToken: "",
          }),
        }),
      );
      using _json = jsonMode();

      const result = await runCommand(truncateCommand, [...argv, "--yes"], { deps });

      expect(result.success).toBe(true);
      expect(logger.out).toHaveBeenCalledWith({
        changed: true,
        workspaceId: testWorkspaceId,
        ...truncated,
      });
    });

    test("returns the warnings it reported in the result and the JSON output", async () => {
      const { loadConfigFile } = await import("#/cli/config/config-loader");
      const { reportWarning } = await import("#/cli/errors/warnings");
      const warning = {
        type: "envValueLooksLikeCredential",
        message: "env.TOKEN looks like a randomly generated credential.",
        context: { path: "env.TOKEN", configPath: "tailor.config.ts" },
      } as const;
      const loadWarning = async () => {
        reportWarning(warning);
        return {
          kind: "config",
          plugins: [],
          config: { db: { tailordb: { files: ["./tailordb/*.ts"] } } },
        } as unknown as Awaited<ReturnType<typeof loadConfigFile>>;
      };
      vi.mocked(loadConfigFile)
        .mockImplementationOnce(loadWarning)
        .mockImplementationOnce(loadWarning);
      using _json = jsonMode();

      const result = await truncateWith(deps, { all: true });
      await runCommand(truncateCommand, ["--all", "--yes"], { deps });

      expect(result.warnings).toEqual([warning]);
      expect(logger.out).toHaveBeenCalledWith(expect.objectContaining({ warnings: [warning] }));
    });

    test("reports no change, and warns about it, when no owned namespace exists", async () => {
      const { loadConfigFile } = await import("#/cli/config/config-loader");
      vi.mocked(loadConfigFile).mockResolvedValueOnce({
        kind: "config",
        plugins: [],
        config: { db: { "shared-db": { external: true } } },
      } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);
      using _json = jsonMode();

      const result = await runCommand(truncateCommand, ["--all", "--yes"], { deps });

      expect(result.success).toBe(true);
      expect(logger.out).toHaveBeenCalledWith({
        changed: false,
        workspaceId: testWorkspaceId,
        namespaces: [],
        tables: [],
        warnings: [
          {
            type: "tailordbNamespacesNotFound",
            message: "No namespaces found in config file.",
            context: {},
          },
        ],
      });
    });
  });
});
