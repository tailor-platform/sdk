import { runCommand } from "@politty/zod";
import { describe, test, expect, vi, aroundEach } from "vitest";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { truncate, truncateCommand, type TruncateOptions } from "./truncate";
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
vi.mock("#/cli/platform/context", () => ({
  loadAccessToken: vi.fn().mockResolvedValue("mock-token"),
  loadWorkspaceId: vi.fn().mockResolvedValue("mock-workspace-id"),
}));

vi.mock("#/cli/args/readonly-guard", () => ({
  assertWritable: vi.fn(),
}));

vi.mock("#/cli/platform/client", async (importOriginal) => ({
  ...(await importOriginal()),
  initOperatorClient: vi.fn().mockImplementation(async () => client),
}));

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
  prompt: {
    confirm: vi.fn().mockResolvedValue(true),
    text: vi.fn().mockResolvedValue(""),
  },
}));

describe("truncate command", () => {
  aroundEach(async (runTest) => {
    // Re-setup default mock behavior after clearAllMocks
    const { prompt } = await import("#/cli/ui/prompt");
    vi.mocked(prompt.confirm).mockResolvedValue(true);
    await runTest();
    vi.restoreAllMocks();
  });

  describe("argument validation", () => {
    const mutuallyExclusiveError =
      "--all truncates every table, so it takes neither --namespace nor table names.";

    test.each<[string, TruncateOptions, string]>([
      [
        "no options are specified",
        {},
        "Please specify one of: --all, --namespace <name>, or table names",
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
      await expect(truncate(options)).rejects.toThrow(message);
    });

    test("rejects table names split between --tables and positional arguments", async () => {
      const { initOperatorClient } = await import("#/cli/platform/client");

      const result = await runCommand(truncateCommand, ["--tables", "User", "Order", "--yes"]);

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain("Order");
      expect(initOperatorClient).not.toHaveBeenCalled();
    });
  });

  describe("confirmation through the command", () => {
    test.each<[string, string[], "truncateTailorDBTypes" | "truncateTailorDBType"]>([
      ["--all", ["--all"], "truncateTailorDBTypes"],
      ["--namespace", ["--namespace", "tailordb"], "truncateTailorDBTypes"],
      ["table names", ["User"], "truncateTailorDBType"],
    ])("truncates after the prompt is accepted for %s", async (_, argv, rpc) => {
      const { prompt } = await import("#/cli/ui/prompt");
      vi.mocked(prompt.confirm).mockResolvedValue(true);
      client[rpc].mockClear();

      const result = await runCommand(truncateCommand, argv);

      expect(result.success).toBe(true);
      expect(prompt.confirm).toHaveBeenCalledWith(expect.objectContaining({ default: false }));
      expect(client[rpc]).toHaveBeenCalledWith(
        expect.objectContaining({ namespaceName: "tailordb" }),
      );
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

      const result = await runCommand(truncateCommand, argv);

      expect(prompt.confirm).toHaveBeenCalledWith(expect.objectContaining({ default: false }));
      expect(result.error).toMatchObject({ code: "TRUNCATE_CANCELLED" });

      expect(client.truncateTailorDBTypes).not.toHaveBeenCalled();
      expect(client.truncateTailorDBType).not.toHaveBeenCalled();
    });
  });

  describe("truncate with --all flag", () => {
    test("truncates all namespaces and returns them", async () => {
      const result = await truncate({ all: true });

      expect(result).toEqual({
        changed: true,
        workspaceId: "mock-workspace-id",
        namespaces: ["tailordb", "anotherdb"],
        tables: [],
      });
      expect(client.truncateTailorDBTypes).toHaveBeenCalledTimes(2);
      expect(client.truncateTailorDBTypes).toHaveBeenCalledWith({
        workspaceId: "mock-workspace-id",
        namespaceName: "tailordb",
      });
      expect(client.truncateTailorDBTypes).toHaveBeenCalledWith({
        workspaceId: "mock-workspace-id",
        namespaceName: "anotherdb",
      });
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

      await truncate({ all: true });

      expect(client.truncateTailorDBTypes).toHaveBeenCalledTimes(1);
      expect(client.truncateTailorDBTypes).toHaveBeenCalledWith({
        workspaceId: "mock-workspace-id",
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

      await truncate({ all: true });

      expect(client.truncateTailorDBTypes).not.toHaveBeenCalled();
      expect(logger.warn).toHaveBeenCalledWith("No namespaces found in config file.");
    });
  });

  describe("truncate with --namespace flag", () => {
    test("truncates all tables in specified namespace", async () => {
      await truncate({ namespace: "tailordb" });

      expect(client.truncateTailorDBTypes).toHaveBeenCalledTimes(1);
      expect(client.truncateTailorDBTypes).toHaveBeenCalledWith({
        workspaceId: "mock-workspace-id",
        namespaceName: "tailordb",
      });
    });

    test("throws error when namespace not found in config", async () => {
      await expect(truncate({ namespace: "nonexistent" })).rejects.toThrow(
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

      await expect(truncate({ namespace: "shared-db" })).rejects.toMatchObject({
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
      await truncate({ tables: names });

      expect(client.truncateTailorDBType).toHaveBeenCalledTimes(names.length);
      for (const tailordbTypeName of names) {
        expect(client.truncateTailorDBType).toHaveBeenCalledWith({
          workspaceId: "mock-workspace-id",
          namespaceName: "tailordb",
          tailordbTypeName,
        });
      }
    });

    test("throws error when table not found in any namespace", async () => {
      const { initOperatorClient } = await import("#/cli/platform/client");

      vi.mocked(initOperatorClient).mockResolvedValueOnce(
        mockOperatorClient({
          truncateTailorDBType: {},
          truncateTailorDBTypes: {},
          listTailorDBTypes: {
            tailordbTypes: [],
            nextPageToken: "",
          },
        }),
      );

      await expect(truncate({ tables: ["NonExistentType"] })).rejects.toThrow(
        "The following tables were not found in any namespace: NonExistentType",
      );
    });

    test("does not truncate when listing a namespace's tables fails", async () => {
      const { initOperatorClient } = await import("#/cli/platform/client");
      const listError = new Error("list failed");
      const client = mockOperatorClient({
        truncateTailorDBType: {},
        truncateTailorDBTypes: {},
        listTailorDBTypes: {},
      });
      client.listTailorDBTypes
        .mockRejectedValueOnce(listError)
        .mockResolvedValueOnce({ tailordbTypes: [{ name: "User" }], nextPageToken: "" });
      vi.mocked(initOperatorClient).mockResolvedValueOnce(client);

      await expect(truncate({ tables: ["User"] })).rejects.toBe(listError);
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
      const { initOperatorClient } = await import("#/cli/platform/client");
      vi.mocked(initOperatorClient).mockResolvedValueOnce(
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

      const result = await runCommand(truncateCommand, [...argv, "--yes"]);

      expect(result.success).toBe(true);
      expect(logger.out).toHaveBeenCalledWith({
        changed: true,
        workspaceId: "mock-workspace-id",
        ...truncated,
      });
    });

    test("reports no change when no owned namespace exists", async () => {
      const { loadConfigFile } = await import("#/cli/config/config-loader");
      vi.mocked(loadConfigFile).mockResolvedValueOnce({
        kind: "config",
        plugins: [],
        config: { db: { "shared-db": { external: true } } },
      } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);
      using _json = jsonMode();

      const result = await runCommand(truncateCommand, ["--all", "--yes"]);

      expect(result.success).toBe(true);
      expect(logger.out).toHaveBeenCalledWith({
        changed: false,
        workspaceId: "mock-workspace-id",
        namespaces: [],
        tables: [],
      });
    });
  });
});
