import { createCommonArgs, runCommand } from "@tailor-platform/sdk/cli";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { seedDumpCommand } from "./dump";

const sdk = vi.hoisted(() => ({
  bundleSeedDumpScript: vi.fn(),
  executeScript: vi.fn(),
  initOperatorClient: vi.fn(),
  loadAccessToken: vi.fn(),
  loadSeedContext: vi.fn(),
  loadWorkspaceId: vi.fn(),
  printTypeDefinitions: vi.fn(),
  show: vi.fn(),
}));

const jsonl = vi.hoisted(() => ({
  appendSeedDataRows: vi.fn(),
  beginSeedDataWrite: vi.fn(),
  commitSeedDataWrite: vi.fn(),
  discardSeedDataWrite: vi.fn(),
  existingSeedDataFiles: vi.fn(),
}));

/**
 * Path the mocked `beginSeedDataWrite`/`commitSeedDataWrite` use for a
 * table's temp/real file, matching the real jsonl.ts naming.
 * @param dataDir - Directory the entity's JSONL file lives in
 * @param typeName - Entity name
 * @returns The (fake) temp file path
 */
function tmpPathFor(dataDir: string, typeName: string): string {
  return `${dataDir}/.${typeName}.jsonl.tmp`;
}

/**
 * All rows appended to a table's temp file across every page, in order.
 * @param dataDir - Directory the entity's JSONL file lives in
 * @param typeName - Entity name
 * @returns The rows passed to every `appendSeedDataRows` call for that table
 */
function appendedRowsFor(dataDir: string, typeName: string): unknown[] {
  const tmpPath = tmpPathFor(dataDir, typeName);
  return jsonl.appendSeedDataRows.mock.calls
    .filter(([path]) => path === tmpPath)
    .flatMap(([, rows]) => rows as unknown[]);
}

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof import("@tailor-platform/sdk/cli")>(
    "@tailor-platform/sdk/cli",
  );
  return mockCliLogger(actual.logger);
});

vi.mock("@tailor-platform/sdk/cli", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tailor-platform/sdk/cli")>()),
  ...sdk,
  logger,
}));
vi.mock("./jsonl", () => jsonl);

type DumpArg = { table: string; limit: number; after: string | null };

/**
 * Reply to each dump script execution with the rows of the requested table,
 * paged by the `limit` and `after` the command asks for.
 * @param rowsByTable - Rows each table holds, ordered by id
 * @returns A mock implementation for executeScript
 */
function dumpRows(rowsByTable: Record<string, { id: string; [key: string]: unknown }[]>) {
  return ({ arg }: { arg: DumpArg }) => {
    const all = rowsByTable[arg.table] ?? [];
    const remaining =
      arg.after !== null && arg.after !== undefined
        ? all.filter((row) => row.id > (arg.after ?? ""))
        : all;
    const rows = remaining.slice(0, arg.limit);
    const cursor = rows.length === arg.limit ? (rows.at(-1)?.id ?? null) : null;
    return Promise.resolve({
      error: undefined,
      logs: "",
      result: JSON.stringify({ success: true, rows, cursor, errors: [] }),
      success: true,
    });
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("TAILOR_PLATFORM_WORKSPACE_ID", undefined);
  vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
  vi.stubEnv("TAILOR_CONFIG_PATH", undefined);
  sdk.loadSeedContext.mockResolvedValue({
    config: { path: "/workspace/tailor.config.ts" },
    distPath: "/seed",
    datasets: { preview: ["cogs"] },
    idpUser: null,
    machineUserName: undefined,
    namespaces: [
      {
        dependencies: { Order: ["User"], User: [] },
        namespace: "tailordb",
        omitFields: { Order: ["orderNumber"], User: [] },
        requiredFields: { Order: [], User: [] },
        selfRefTypes: [],
        types: ["Order", "User"],
      },
    ],
  });
  sdk.show.mockResolvedValue({ auth: "auth" });
  sdk.loadAccessToken.mockResolvedValue("token");
  sdk.loadWorkspaceId.mockResolvedValue("workspace-id");
  sdk.initOperatorClient.mockReturnValue({});
  sdk.bundleSeedDumpScript.mockResolvedValue({
    bundledCode: "dump-code",
    namespace: "tailordb",
  });
  sdk.executeScript.mockImplementation(dumpRows({ Order: [], User: [] }));
  jsonl.existingSeedDataFiles.mockReturnValue([]);
  jsonl.beginSeedDataWrite.mockImplementation((dataDir: string, typeName: string) =>
    tmpPathFor(dataDir, typeName),
  );
});

afterEach(() => {
  vi.unstubAllEnvs();
});

function runDumpCommand(args: string[]) {
  return runCommand(seedDumpCommand, args, {
    // Parse global arguments like the plugin entrypoint.
    globalArgs: z.strictObject(createCommonArgs({ verboseAlias: "v" })),
  });
}

async function runDump(args: string[]): Promise<void> {
  const result = await runDumpCommand(["--machine-user", "manager", ...args]);
  expect(result.exitCode).toBe(0);
}

describe("seedDumpCommand", () => {
  test("prints the type definitions loading the seed context generated", async () => {
    sdk.loadSeedContext.mockResolvedValue({
      ...(await sdk.loadSeedContext()),
      typeDefinitions: { written: true, path: path.resolve("tailor.d.ts") },
    });

    await runDump([]);

    expect(sdk.printTypeDefinitions).toHaveBeenCalledWith({
      written: true,
      path: path.resolve("tailor.d.ts"),
    });
  });

  test("runs as the machine user the seed context resolves", async () => {
    const base = await sdk.loadSeedContext();
    sdk.loadSeedContext.mockResolvedValue({
      ...base,
      resolveMachineUser: () => ({ namespace: "partner-auth", machineUserName: "admin" }),
    });

    const result = await runDumpCommand(["--machine-user", "partner-auth/admin"]);

    expect(result.exitCode).toBe(0);
    expect(sdk.show).not.toHaveBeenCalled();
    expect(sdk.executeScript).toHaveBeenCalledWith(
      expect.objectContaining({ invoker: { namespace: "partner-auth", machineUserName: "admin" } }),
    );
  });

  test("writes every table in dependency order", async () => {
    sdk.executeScript.mockImplementation(
      dumpRows({
        Order: [{ id: "o1", user: "u1" }],
        User: [{ id: "u1", name: "Ada" }],
      }),
    );

    await runDump([]);

    expect(jsonl.commitSeedDataWrite.mock.calls.map(([, table]) => table)).toEqual([
      "User",
      "Order",
    ]);
    expect(appendedRowsFor("/seed/data", "User")).toEqual([{ id: "u1", name: "Ada" }]);
  });

  test("drops platform-assigned fields but keeps explicit nulls in dumped rows", async () => {
    sdk.executeScript.mockImplementation(
      dumpRows({
        Order: [{ id: "o1", note: null, orderNumber: 7, user: "u1" }],
        User: [],
      }),
    );

    await runDump([]);

    // `orderNumber` is a serial field (dropped); `note: null` is an explicit
    // value and must survive so `apply` writes NULL rather than letting a
    // column default or `hooks.create` fill it in.
    expect(appendedRowsFor("/seed/data", "Order")).toEqual([{ id: "o1", note: null, user: "u1" }]);
  });

  test("pages through a table until it is exhausted", async () => {
    sdk.executeScript.mockImplementation(
      dumpRows({
        Order: [],
        User: [{ id: "u1" }, { id: "u2" }, { id: "u3" }],
      }),
    );

    await runDump(["--page-size", "2", "User"]);

    const dumpArgs = sdk.executeScript.mock.calls.map(
      ([options]) => (options as { arg: DumpArg }).arg,
    );
    const userPages = dumpArgs.filter((dumpArg) => dumpArg.table === "User");
    expect(userPages.map((dumpArg) => dumpArg.after)).toEqual([null, "u2"]);
    // Streamed in two pages rather than one call with every row.
    const tmpPath = tmpPathFor("/seed/data", "User");
    expect(jsonl.appendSeedDataRows).toHaveBeenNthCalledWith(1, tmpPath, [
      { id: "u1" },
      { id: "u2" },
    ]);
    expect(jsonl.appendSeedDataRows).toHaveBeenNthCalledWith(2, tmpPath, [{ id: "u3" }]);
    expect(jsonl.commitSeedDataWrite).toHaveBeenCalledWith("/seed/data", "User", tmpPath, false);
  });

  test("writes to --out instead of the seed data directory", async () => {
    await runDump(["--out", "/tmp/snapshot", "User"]);

    expect(jsonl.beginSeedDataWrite).toHaveBeenCalledWith("/tmp/snapshot", "User");
    expect(jsonl.commitSeedDataWrite).toHaveBeenCalledWith(
      "/tmp/snapshot",
      "User",
      tmpPathFor("/tmp/snapshot", "User"),
      false,
    );
    expect(appendedRowsFor("/tmp/snapshot", "User")).toEqual([]);
  });

  test("writes into a dataset directory under the seed data directory", async () => {
    await runDump(["--dataset", "snapshot", "User", "--json"]);

    expect(jsonl.existingSeedDataFiles).toHaveBeenCalledWith("/seed/data/snapshot", ["User"]);
    expect(jsonl.commitSeedDataWrite).toHaveBeenCalledWith(
      "/seed/data/snapshot",
      "User",
      tmpPathFor("/seed/data/snapshot", "User"),
      false,
    );
    expect(logger.out).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/seed/data/snapshot", dataset: "snapshot" }),
    );
  });

  test("rejects an invalid dataset name even when there is nothing to dump", async () => {
    sdk.loadSeedContext.mockResolvedValueOnce({
      config: { path: "/workspace/tailor.config.ts" },
      distPath: "/seed",
      datasets: {},
      idpUser: null,
      namespaces: [],
    });

    const result = await runDumpCommand(["--dataset", "bad.name"]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain('"bad.name" is not a valid dataset name');
  });

  test("suggests another dataset when the dataset already holds the files", async () => {
    jsonl.existingSeedDataFiles.mockReturnValue(["User"]);

    const result = await runDumpCommand(["--machine-user", "manager", "--dataset", "snapshot"]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain(
      "Pass --force to overwrite them, or --dataset with another name.",
    );
    expect(sdk.show).not.toHaveBeenCalled();
  });

  test("rejects --dataset together with --out before remote operations", async () => {
    const result = await runDumpCommand([
      "--machine-user",
      "manager",
      "--dataset",
      "snapshot",
      "--out",
      "/tmp/snapshot",
    ]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("--dataset and --out cannot be combined");
    expect(sdk.show).not.toHaveBeenCalled();
    expect(jsonl.beginSeedDataWrite).not.toHaveBeenCalled();
  });

  test("rejects a dataset name the datasets option combines several directories under", async () => {
    const result = await runDumpCommand(["--machine-user", "manager", "--dataset", "preview"]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("names a dataset in seedPlugin options");
    expect(jsonl.beginSeedDataWrite).not.toHaveBeenCalled();
  });

  test("refuses to overwrite existing files without --force", async () => {
    jsonl.existingSeedDataFiles.mockReturnValue(["User"]);

    const result = await runDumpCommand(["--machine-user", "manager"]);

    expect(result.exitCode).toBe(1);
    expect(jsonl.beginSeedDataWrite).not.toHaveBeenCalled();
    expect(sdk.show).not.toHaveBeenCalled();
    expect(sdk.executeScript).not.toHaveBeenCalled();
  });

  test("overwrites existing files with --force", async () => {
    jsonl.existingSeedDataFiles.mockReturnValue(["User"]);

    await runDump(["--force", "User"]);

    expect(jsonl.commitSeedDataWrite).toHaveBeenCalledWith(
      "/seed/data",
      "User",
      tmpPathFor("/seed/data", "User"),
      true,
    );
    expect(appendedRowsFor("/seed/data", "User")).toEqual([]);
  });

  test("rejects dumping the IdP user before touching the config", async () => {
    const result = await runDumpCommand(["--machine-user", "manager", "_User"]);

    expect(result.exitCode).toBe(1);
    expect(sdk.loadSeedContext).not.toHaveBeenCalled();
    expect(jsonl.beginSeedDataWrite).not.toHaveBeenCalled();
  });

  test("fails when a machine user is configured nowhere", async () => {
    const result = await runDumpCommand([]);

    expect(result.exitCode).toBe(1);
    expect(sdk.show).not.toHaveBeenCalled();
    expect(jsonl.beginSeedDataWrite).not.toHaveBeenCalled();
  });

  test("succeeds without remote operations when the project has no tables", async () => {
    sdk.loadSeedContext.mockResolvedValueOnce({
      config: { path: "/workspace/tailor.config.ts" },
      distPath: "/seed",
      idpUser: null,
      machineUserName: undefined,
      namespaces: [],
    });

    const result = await runDumpCommand(["--json"]);

    expect(result.exitCode).toBe(0);
    expect(logger.out).toHaveBeenCalledWith({ success: true, dumped: {} });
    expect(sdk.show).not.toHaveBeenCalled();
    expect(sdk.executeScript).not.toHaveBeenCalled();
  });

  test("reports the row count per table in JSON mode", async () => {
    sdk.executeScript.mockImplementation(
      dumpRows({ Order: [{ id: "o1" }], User: [{ id: "u1" }, { id: "u2" }] }),
    );

    await runDump(["--json"]);

    expect(logger.out).toHaveBeenCalledWith({
      success: true,
      path: "/seed/data",
      dumped: { Order: 1, User: 2 },
    });
  });

  test("fails the run when the dump script reports an error", async () => {
    sdk.executeScript.mockResolvedValue({
      error: undefined,
      logs: "",
      result: JSON.stringify({ success: false, rows: [], cursor: null, errors: ["User: boom"] }),
      success: true,
    });

    const result = await runDumpCommand(["--machine-user", "manager", "User"]);

    expect(result.exitCode).toBe(1);
    expect(jsonl.commitSeedDataWrite).not.toHaveBeenCalled();
    // The temp file opened for the attempt is cleaned up rather than left behind.
    expect(jsonl.discardSeedDataWrite).toHaveBeenCalledWith(tmpPathFor("/seed/data", "User"));
  });

  test("discards the temp file when commitSeedDataWrite itself fails", async () => {
    sdk.executeScript.mockImplementation(dumpRows({ User: [{ id: "u1" }] }));
    jsonl.commitSeedDataWrite.mockImplementationOnce(() => {
      throw new Error("EACCES: permission denied");
    });

    const result = await runDumpCommand(["--machine-user", "manager", "User"]);

    expect(result.exitCode).toBe(1);
    // The temp file created by beginSeedDataWrite is cleaned up even though
    // the failure came from commitSeedDataWrite (the rename), not dumpTable.
    expect(jsonl.discardSeedDataWrite).toHaveBeenCalledWith(tmpPathFor("/seed/data", "User"));
  });

  test("warns which tables were written before a mid-run failure", async () => {
    const dumpUser = dumpRows({ User: [{ id: "u1", name: "Ada" }] });
    sdk.executeScript.mockImplementation((options: { arg: DumpArg }) => {
      if (options.arg.table === "Order") {
        return Promise.resolve({
          error: undefined,
          logs: "",
          result: JSON.stringify({
            success: false,
            rows: [],
            cursor: null,
            errors: ["Order: boom"],
          }),
          success: true,
        });
      }
      return dumpUser(options);
    });

    const result = await runDumpCommand(["--machine-user", "manager"]);

    expect(result.exitCode).toBe(1);
    // Only the table written before the failure (User, dumped before Order in
    // dependency order) is committed; the failing table's temp file is
    // discarded, so /seed/data/Order.jsonl is never touched by this run.
    expect(jsonl.commitSeedDataWrite).toHaveBeenCalledTimes(1);
    expect(jsonl.commitSeedDataWrite).toHaveBeenCalledWith(
      "/seed/data",
      "User",
      tmpPathFor("/seed/data", "User"),
      false,
    );
    expect(appendedRowsFor("/seed/data", "User")).toEqual([{ id: "u1", name: "Ada" }]);
    expect(jsonl.discardSeedDataWrite).toHaveBeenCalledWith(tmpPathFor("/seed/data", "Order"));
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("Dump failed after writing 1 table(s) to /seed/data: User."),
      { mode: "plain" },
    );
  });
});

describe("seedDumpCommand with a table name several namespaces define", () => {
  test("writes each namespace's table to the file named after its namespace", async () => {
    sdk.loadSeedContext.mockResolvedValue({
      config: { path: "/workspace/tailor.config.ts" },
      distPath: "/seed",
      idpUser: null,
      machineUserName: undefined,
      namespaces: ["shop-db", "crm-db"].map((namespace) => ({
        dependencies: { Customer: [] },
        namespace,
        requiredFields: { Customer: [] },
        selfRefTypes: [],
        types: ["Customer"],
        entityNames: { Customer: `${namespace}.Customer` },
      })),
    });
    sdk.executeScript.mockImplementation(dumpRows({ Customer: [{ id: "c1" }] }));

    await runDump(["--json", "crm-db.Customer"]);

    expect(sdk.loadSeedContext).toHaveBeenCalledWith(
      expect.objectContaining({ allowSharedTableNames: true }),
    );
    expect(jsonl.beginSeedDataWrite).toHaveBeenCalledTimes(1);
    expect(jsonl.beginSeedDataWrite).toHaveBeenCalledWith("/seed/data", "crm-db.Customer");
    expect(sdk.executeScript).toHaveBeenCalledWith(
      expect.objectContaining({ arg: expect.objectContaining({ table: "Customer" }) }),
    );
    expect(logger.out).toHaveBeenCalledWith({
      success: true,
      path: "/seed/data",
      dumped: { "crm-db.Customer": 1 },
    });
  });
});
