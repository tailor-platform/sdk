import { createCommonArgs, errorToJson, runCommand } from "@tailor-platform/sdk/cli";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { seedApplyCommand } from "./apply";

const sdk = vi.hoisted(() => ({
  assertNoActiveScriptWorkflow: vi.fn(),
  bundleSeedScript: vi.fn(),
  chunkSeedData: vi.fn(),
  initOperatorClient: vi.fn(),
  loadAccessToken: vi.fn(),
  loadSeedContext: vi.fn(),
  loadWorkspaceId: vi.fn(),
  printTruncateProgress: vi.fn(),
  printTypeDefinitions: vi.fn(),
  prompt: { confirm: vi.fn() },
  show: vi.fn(),
  truncate: vi.fn(),
  withScriptWorkflow: vi.fn(),
}));

const workflow = vi.hoisted(() => ({
  runScript: vi.fn(),
}));

const jsonl = vi.hoisted(() => ({
  assertSeedDataDirectory: vi.fn(),
  loadLocatedSeedRows: vi.fn(),
  loadSeedData: vi.fn(),
}));

const seedModule = vi.hoisted(() => ({
  hookSeedRows: vi.fn(),
}));

const datasets = vi.hoisted(() => ({
  selectDatasets: vi.fn(),
}));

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
vi.mock("./seed-data", () => seedModule);
vi.mock("./jsonl", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./jsonl")>()),
  ...jsonl,
}));
vi.mock("./datasets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./datasets")>()),
  ...datasets,
}));

beforeEach(() => {
  vi.resetAllMocks();
  datasets.selectDatasets.mockReturnValue({ names: [], dirs: [] });
  seedModule.hookSeedRows.mockImplementation(
    async ({ rows }: { rows: Record<string, unknown>[] }) =>
      rows.map((row) => ({ password: "pw", ...row })),
  );
  // Isolate the env-bound args so ambient shell exports cannot leak in.
  vi.stubEnv("TAILOR_PLATFORM_WORKSPACE_ID", undefined);
  vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
  vi.stubEnv("TAILOR_CONFIG_PATH", undefined);
  sdk.loadSeedContext.mockResolvedValue({
    config: { path: "/workspace/tailor.config.ts" },
    distPath: "/seed",
    idpUser: {
      idpNamespace: "idp",
      seedScriptCode: "seed-user-code",
      listScriptCode: "list-user-code",
      truncateScriptCode: "truncate-user-code",
    },
    machineUserName: undefined,
    namespaces: [
      {
        dependencies: { User: [] },
        namespace: "tailordb",
        requiredFields: { User: [] },
        selfRefTypes: [],
        types: ["User"],
      },
    ],
  });
  sdk.show.mockResolvedValue({ auth: "auth" });
  sdk.loadAccessToken.mockResolvedValue("token");
  sdk.loadWorkspaceId.mockResolvedValue("workspace-id");
  sdk.initOperatorClient.mockReturnValue({});
  sdk.truncate.mockResolvedValue(undefined);
  sdk.withScriptWorkflow.mockImplementation(
    async (
      options: { name: string },
      use: (run: (arg: unknown) => Promise<unknown>) => Promise<unknown>,
    ) => use((arg) => workflow.runScript({ name: options.name, arg })),
  );
  workflow.runScript.mockImplementation(({ name }: { name: string }) =>
    Promise.resolve({
      error: undefined,
      logs: "",
      result: idpScriptResult(name, [{ id: "1", name: "Ada" }]),
      success: true,
    }),
  );
  jsonl.loadSeedData.mockImplementation((_dataDir: string, typeNames: string[]) =>
    Object.fromEntries(typeNames.map((typeName) => [typeName, []])),
  );
  jsonl.loadLocatedSeedRows.mockReturnValue(locatedUserRows([{ name: "Ada" }]));
});

afterEach(() => {
  vi.unstubAllEnvs();
});

type IdpUserRef = { id: string; name: string };

/**
 * Default result for the IdP scripts: the listing returns `users`, each
 * truncate chunk reports every user in it deleted, and seeding reports one row.
 * @param name - Script name passed to executeScript
 * @param users - Users the listing script returns
 * @param chunk - Users passed to the truncate script, when any
 * @returns Serialized script result
 */
function idpScriptResult(name: string, users: IdpUserRef[], chunk?: unknown[]): string {
  if (name === "tailor-seed-idp-list--idp") {
    return JSON.stringify({ success: true, users });
  }
  if (name === "tailor-seed-idp-truncate--idp") {
    const total = chunk?.length ?? users.length;
    return JSON.stringify({ success: true, deleted: total, notFound: 0, total, errors: [] });
  }
  return '{"success":true,"processed":1}';
}

function locatedUserRows(rows: Record<string, unknown>[]) {
  return rows.map((row, index) => ({
    row,
    location: { file: "/seed/data/_User.jsonl", line: index + 1 },
  }));
}

function runApplyCommand(args: string[]) {
  return runCommand(seedApplyCommand, args, {
    // Parse global arguments like the plugin entrypoint.
    globalArgs: z.strictObject(createCommonArgs({ verboseAlias: "v" })),
  });
}

async function runApply(args: string[]): Promise<void> {
  const result = await runApplyCommand(["--machine-user", "manager", ...args]);
  expect(result.exitCode).toBe(0);
}

describe("seedApplyCommand", () => {
  test.each([false, true])("applies all datasets with truncate and no-base=%j", async (noBase) => {
    datasets.selectDatasets.mockReturnValue({
      names: ["cogs", "local"],
      dirs: ["/seed/data/cogs", "/seed/data/local"],
    });
    await runApply([
      "--all-datasets",
      "--truncate",
      "--yes",
      "--json",
      ...(noBase ? ["--no-base"] : []),
    ]);
    expect(datasets.selectDatasets).toHaveBeenCalledWith(expect.anything(), [], true);
    const dirs = [...(noBase ? [] : ["/seed/data"]), "/seed/data/cogs", "/seed/data/local"];
    expect(jsonl.loadSeedData).toHaveBeenCalledWith(dirs, ["User"], expect.anything());
    expect(jsonl.loadLocatedSeedRows).toHaveBeenCalledWith(dirs, "_User", { keyField: "name" });
    expect(sdk.truncate).toHaveBeenCalledWith({
      configPath: undefined,
      profile: undefined,
      workspaceId: undefined,
      all: true,
      onProgress: sdk.printTruncateProgress,
    });
    expect(logger.out).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, datasets: ["cogs", "local"] }),
    );
  });

  describe("_User password", () => {
    test("passes the rows through the _User schema hook from the base data directory", async () => {
      await runApply(["_User"]);
      expect(seedModule.hookSeedRows).toHaveBeenCalledWith({
        schemaDir: "/seed/data",
        table: "_User",
        rows: [{ name: "Ada" }],
      });
    });

    test("sends a password the hook supplied as initialPassword and keeps one written in the file", async () => {
      jsonl.loadLocatedSeedRows.mockReturnValue(
        locatedUserRows([{ name: "Ada" }, { name: "Bob", password: "own" }]),
      );
      await runApply(["--upsert", "_User"]);
      expect(workflow.runScript).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "tailor-seed-idp-seed--idp",
          arg: expect.objectContaining({
            users: [
              { name: "Ada", initialPassword: "pw" },
              { name: "Bob", password: "own" },
            ],
          }),
        }),
      );
    });

    test("still sends a row without password when the environment has none", async () => {
      seedModule.hookSeedRows.mockImplementation(async ({ rows }: { rows: unknown[] }) => rows);
      await runApply(["_User"]);
      expect(workflow.runScript).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "tailor-seed-idp-seed--idp",
          arg: expect.objectContaining({ users: [{ name: "Ada" }] }),
        }),
      );
    });
  });

  test("rejects all datasets combined with named datasets before loading context", async () => {
    const result = await runApplyCommand(["--all-datasets", "--dataset", "cogs"]);
    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("cannot be combined with --dataset");
    expect(sdk.loadSeedContext).not.toHaveBeenCalled();
    expect(sdk.truncate).not.toHaveBeenCalled();
  });

  test("rejects a missing generated data directory before remote operations", async () => {
    jsonl.assertSeedDataDirectory.mockImplementationOnce(() => {
      throw new Error("Seed data directory not found: /seed/data");
    });

    const result = await runApplyCommand(["--machine-user", "manager", "--truncate", "--yes"]);

    expect(result.exitCode).toBe(1);
    expect(jsonl.assertSeedDataDirectory).toHaveBeenCalledWith("/seed/data");
    expect(sdk.show).not.toHaveBeenCalled();
    expect(sdk.loadAccessToken).not.toHaveBeenCalled();
    expect(sdk.loadWorkspaceId).not.toHaveBeenCalled();
    expect(sdk.truncate).not.toHaveBeenCalled();
    expect(workflow.runScript).not.toHaveBeenCalled();
  });

  test("reads the base data alone when no dataset is selected", async () => {
    await runApply([]);

    expect(datasets.selectDatasets).toHaveBeenCalledWith(expect.anything(), [], false);
    expect(jsonl.loadSeedData).toHaveBeenCalledWith(["/seed/data"], ["User"], {
      requireId: false,
      requiredFieldsByType: {},
    });
    expect(jsonl.loadLocatedSeedRows).toHaveBeenCalledWith(["/seed/data"], "_User", {
      keyField: "name",
    });
  });

  test("reads the selected datasets on top of the base data", async () => {
    datasets.selectDatasets.mockReturnValue({
      names: ["cogs", "local"],
      dirs: ["/seed/data/cogs", "/seed/data/local"],
    });

    await runApply(["--dataset", "preview", "--dataset", "local", "--json"]);

    expect(datasets.selectDatasets).toHaveBeenCalledWith(
      expect.anything(),
      ["preview", "local"],
      false,
    );
    const dataDirs = ["/seed/data", "/seed/data/cogs", "/seed/data/local"];
    expect(jsonl.loadSeedData).toHaveBeenCalledWith(dataDirs, ["User"], expect.anything());
    expect(jsonl.loadLocatedSeedRows).toHaveBeenCalledWith(dataDirs, "_User", {
      keyField: "name",
    });
    expect(logger.out).toHaveBeenCalledWith(
      expect.objectContaining({ success: true, datasets: ["cogs", "local"] }),
    );
  });

  test("reads only the selected datasets with --no-base", async () => {
    datasets.selectDatasets.mockReturnValue({
      names: ["snapshot"],
      dirs: ["/seed/data/snapshot"],
    });

    await runApply(["--dataset", "snapshot", "--no-base"]);

    expect(jsonl.assertSeedDataDirectory).toHaveBeenCalledWith("/seed/data");
    expect(jsonl.loadSeedData).toHaveBeenCalledWith(
      ["/seed/data/snapshot"],
      ["User"],
      expect.anything(),
    );
  });

  test("rejects --no-base without a dataset before remote operations", async () => {
    const result = await runApplyCommand(["--machine-user", "manager", "--no-base"]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("--no-base needs at least one --dataset");
    expect(sdk.show).not.toHaveBeenCalled();
    expect(jsonl.loadSeedData).not.toHaveBeenCalled();
    expect(jsonl.loadLocatedSeedRows).not.toHaveBeenCalled();
  });

  test("reads every row before truncating, so unreadable data changes nothing", async () => {
    jsonl.loadLocatedSeedRows.mockImplementation(() => {
      throw new Error('name "Ada" is already defined at _User.jsonl:1.');
    });

    const result = await runApplyCommand(["--machine-user", "manager", "--truncate", "--yes"]);

    expect(result.exitCode).toBe(1);
    expect(sdk.show).not.toHaveBeenCalled();
    expect(sdk.truncate).not.toHaveBeenCalled();
    expect(workflow.runScript).not.toHaveBeenCalled();
  });

  test("rejects _User rows that repeat a name at their lines before truncating or applying anything", async () => {
    datasets.selectDatasets.mockReturnValue({ names: ["local"], dirs: ["/seed/data/local"] });
    const base = path.join(process.cwd(), "seed/data/_User.jsonl");
    const local = path.join(process.cwd(), "seed/data/local/_User.jsonl");
    jsonl.loadLocatedSeedRows.mockReturnValue([
      { row: { name: "Ada" }, location: { file: base, line: 1 } },
      { row: { name: "Bob" }, location: { file: base, line: 2 } },
      { row: { name: "Ada" }, location: { file: base, line: 4 } },
      { row: { name: "Carol" }, location: { file: local, line: 1 } },
      { row: { name: "Carol" }, location: { file: local, line: 2 } },
    ]);

    const result = await runApplyCommand([
      "--machine-user",
      "manager",
      "--dataset",
      "local",
      "--truncate",
      "--yes",
    ]);

    expect(result.exitCode).toBe(1);
    expect(errorToJson(result.error).error.message).toBe(
      "seed/data/_User.jsonl:4: _User has rows that repeat a name, so nothing was applied. " +
        "Remove the repeated rows and run the command again.\n" +
        "seed/data/_User.jsonl:4 (Ada): duplicate of seed/data/_User.jsonl:1\n" +
        "seed/data/local/_User.jsonl:2 (Carol): duplicate of seed/data/local/_User.jsonl:1",
    );
    expect(sdk.show).not.toHaveBeenCalled();
    expect(sdk.truncate).not.toHaveBeenCalled();
    expect(workflow.runScript).not.toHaveBeenCalled();
  });

  test("rejects an unknown dataset even when nothing is left to seed", async () => {
    datasets.selectDatasets.mockImplementation(() => {
      throw new Error('Unknown dataset "typo".');
    });

    const result = await runApplyCommand(["--skip-idp", "_User", "--dataset", "typo"]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain('Unknown dataset "typo".');
    expect(logger.success).not.toHaveBeenCalled();
  });

  test("succeeds without remote operations when the project has no seed targets", async () => {
    sdk.loadSeedContext.mockResolvedValueOnce({
      distPath: "/seed",
      idpUser: null,
      machineUserName: undefined,
      namespaces: [],
    });

    const result = await runApplyCommand(["--truncate", "--yes", "--json"]);

    expect(result.exitCode).toBe(0);
    expect(logger.out).toHaveBeenCalledWith({ success: true, processed: {} });
    expect(logger.success).toHaveBeenCalledWith("No seed targets found.");
    expect(sdk.show).not.toHaveBeenCalled();
    expect(sdk.loadAccessToken).not.toHaveBeenCalled();
    expect(sdk.loadWorkspaceId).not.toHaveBeenCalled();
    expect(sdk.initOperatorClient).not.toHaveBeenCalled();
    expect(sdk.truncate).not.toHaveBeenCalled();
    expect(workflow.runScript).not.toHaveBeenCalled();
    expect(jsonl.assertSeedDataDirectory).not.toHaveBeenCalled();
    expect(jsonl.loadSeedData).not.toHaveBeenCalled();
  });

  test("succeeds without remote operations when --skip-idp removes the only target", async () => {
    sdk.loadSeedContext.mockResolvedValueOnce({
      distPath: "/seed",
      idpUser: {
        seedScriptCode: "seed-user-code",
        listScriptCode: "list-user-code",
        truncateScriptCode: "truncate-user-code",
      },
      machineUserName: undefined,
      namespaces: [],
    });

    const result = await runApplyCommand([
      "--machine-user",
      "manager",
      "--skip-idp",
      "--truncate",
      "--yes",
    ]);

    expect(result.exitCode).toBe(0);
    expect(logger.success).toHaveBeenCalledWith("No seed targets found.");
    expect(sdk.show).not.toHaveBeenCalled();
    expect(sdk.loadAccessToken).not.toHaveBeenCalled();
    expect(sdk.loadWorkspaceId).not.toHaveBeenCalled();
    expect(sdk.initOperatorClient).not.toHaveBeenCalled();
    expect(sdk.truncate).not.toHaveBeenCalled();
    expect(workflow.runScript).not.toHaveBeenCalled();
  });

  test("truncates all TailorDB data and the IdP user before seeding by default", async () => {
    await runApply(["--truncate", "--yes"]);

    expect(sdk.truncate).toHaveBeenCalledWith({
      all: true,
      configPath: undefined,
      profile: undefined,
      workspaceId: undefined,
      onProgress: sdk.printTruncateProgress,
    });
    expect(workflow.runScript).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ name: "tailor-seed-idp-list--idp" }),
    );
    expect(workflow.runScript).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ name: "tailor-seed-idp-truncate--idp" }),
    );
    expect(workflow.runScript).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ name: "tailor-seed-idp-seed--idp" }),
    );
  });

  test("prints the type definitions loading the seed context generated", async () => {
    sdk.loadSeedContext.mockResolvedValue({
      ...(await sdk.loadSeedContext()),
      typeDefinitions: { written: true, path: path.resolve("tailor.d.ts") },
    });

    await runApply([]);

    expect(sdk.printTypeDefinitions).toHaveBeenCalledWith({
      written: true,
      path: path.resolve("tailor.d.ts"),
    });
  });

  test("checks every workflow the command touches for a running execution before truncating", async () => {
    await runApply(["--truncate", "--yes", "--profile", "staging"]);

    expect(sdk.assertNoActiveScriptWorkflow).toHaveBeenCalledWith({
      client: expect.anything(),
      workspaceId: "workspace-id",
      profile: "staging",
      names: [
        "tailor-seed-tailordb--tailordb",
        "tailor-seed-idp-seed--idp",
        "tailor-seed-idp-list--idp",
        "tailor-seed-idp-truncate--idp",
      ],
    });
  });

  test("checks only the workflows of the selected entities when tables are filtered", async () => {
    await runApply(["--truncate", "--yes", "_User"]);

    expect(sdk.assertNoActiveScriptWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        names: [
          "tailor-seed-idp-seed--idp",
          "tailor-seed-idp-list--idp",
          "tailor-seed-idp-truncate--idp",
        ],
      }),
    );
  });

  test.each([
    ["", []],
    [" with --yes", ["--yes"]],
  ])(
    "neither asks nor deletes%s when an earlier run of a seed workflow is still executing",
    async (_name, flags) => {
      sdk.assertNoActiveScriptWorkflow.mockRejectedValue(new Error("still executing"));

      const result = await runApplyCommand(["--machine-user", "manager", "--truncate", ...flags]);

      expect(result.exitCode).not.toBe(0);
      expect(sdk.prompt.confirm).not.toHaveBeenCalled();
      expect(sdk.truncate).not.toHaveBeenCalled();
      expect(workflow.runScript).not.toHaveBeenCalled();
    },
  );

  test("does not check for running executions without --truncate", async () => {
    await runApply(["--yes"]);

    expect(sdk.assertNoActiveScriptWorkflow).not.toHaveBeenCalled();
  });

  test("limits truncation to a namespace and excludes the IdP user", async () => {
    await runApply(["--truncate", "--yes", "--namespace", "tailordb"]);

    expect(sdk.truncate).toHaveBeenCalledWith({
      configPath: undefined,
      namespace: "tailordb",
      profile: undefined,
      workspaceId: undefined,
      onProgress: sdk.printTruncateProgress,
    });
    expect(workflow.runScript).not.toHaveBeenCalled();
  });

  test("limits truncation to selected TailorDB tables and excludes the IdP user", async () => {
    await runApply(["--truncate", "--yes", "User"]);

    expect(sdk.truncate).toHaveBeenCalledWith({
      configPath: undefined,
      profile: undefined,
      tables: ["User"],
      workspaceId: undefined,
      onProgress: sdk.printTruncateProgress,
    });
    expect(workflow.runScript).not.toHaveBeenCalled();
  });

  test("truncates and seeds only the IdP user when it is the selected entity", async () => {
    await runApply(["--truncate", "--yes", "_User"]);

    expect(sdk.truncate).not.toHaveBeenCalled();
    expect(workflow.runScript).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ name: "tailor-seed-idp-list--idp" }),
    );
    expect(workflow.runScript).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ name: "tailor-seed-idp-truncate--idp" }),
    );
    expect(workflow.runScript).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ name: "tailor-seed-idp-seed--idp" }),
    );
  });

  test("skips IdP user truncation and seeding with --skip-idp", async () => {
    await runApply(["--truncate", "--yes", "--skip-idp"]);

    expect(sdk.truncate).toHaveBeenCalledWith(expect.objectContaining({ all: true }));
    expect(workflow.runScript).not.toHaveBeenCalled();
  });

  test("asks for confirmation before truncating without --yes", async () => {
    sdk.prompt.confirm.mockResolvedValue(true);

    await runApply(["--truncate"]);

    expect(sdk.prompt.confirm).toHaveBeenCalledWith({
      message: "Are you sure you want to truncate?",
      default: false,
    });
    expect(sdk.truncate).toHaveBeenCalledWith(expect.objectContaining({ all: true }));
  });

  test("does not truncate when the confirmation is declined", async () => {
    sdk.prompt.confirm.mockResolvedValue(false);

    const result = await runApplyCommand(["--machine-user", "manager", "--truncate"]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("Truncate cancelled.");
    expect(sdk.truncate).not.toHaveBeenCalled();
  });

  test("fails without a result on stdout when the confirmation is refused", async () => {
    const refusal = new Error("Interactive confirmations are not available in this environment.");
    sdk.prompt.confirm.mockRejectedValue(refusal);

    const result = await runApplyCommand(["--machine-user", "manager", "--truncate", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.error).toBe(refusal);
    expect(sdk.truncate).not.toHaveBeenCalled();
    expect(logger.out).not.toHaveBeenCalled();
  });

  test("seeds the _User rows after a namespace fails", async () => {
    jsonl.loadSeedData.mockImplementation((_dataDir: string, typeNames: string[]) =>
      Object.fromEntries(typeNames.map((typeName) => [typeName, [{ id: "1" }]])),
    );
    sdk.bundleSeedScript.mockResolvedValue({
      namespace: "tailordb",
      bundledCode: "code",
      typesIncluded: [],
    });
    sdk.chunkSeedData.mockImplementation(({ data, order }: { data: unknown; order: string[] }) => [
      { data, order, total: 1, index: 0 },
    ]);
    workflow.runScript.mockImplementation(({ name }: { name: string }) =>
      Promise.resolve(
        name === "tailor-seed-tailordb--tailordb"
          ? { error: "boom", logs: "", result: "", success: false }
          : { error: undefined, logs: "", result: idpScriptResult(name, []), success: true },
      ),
    );

    const result = await runApplyCommand(["--machine-user", "manager"]);

    expect(result.exitCode).toBe(1);
    expect(workflow.runScript).toHaveBeenCalledWith(
      expect.objectContaining({ name: "tailor-seed-idp-seed--idp" }),
    );
  });

  test("does not print a success line when every _User row fails", async () => {
    workflow.runScript.mockImplementation(({ name }: { name: string }) =>
      Promise.resolve({
        error: undefined,
        logs: "",
        result:
          name === "tailor-seed-idp-seed--idp"
            ? JSON.stringify({
                success: false,
                processed: 0,
                created: 0,
                updated: 0,
                skipped: 0,
                errors: ["Row 0 (Ada): boom"],
              })
            : '{"success":true,"deleted":1}',
        success: true,
      }),
    );

    const result = await runApplyCommand(["--machine-user", "manager"]);

    expect(result.exitCode).toBe(1);
    const loggedLines = logger.log.mock.calls.map(([line]) => String(line));
    expect(loggedLines.some((line) => line.includes("✓ _User"))).toBe(false);
  });

  test("splits _User rows into row-count chunks and aggregates processed counts", async () => {
    const rows = Array.from({ length: 51 }, (_, i) => ({ name: `user-${i}` }));
    jsonl.loadLocatedSeedRows.mockReturnValue(locatedUserRows(rows));
    workflow.runScript.mockImplementation(
      ({ name, arg }: { name: string; arg?: { users?: unknown[] } }) =>
        Promise.resolve({
          error: undefined,
          logs: "",
          result:
            name === "tailor-seed-idp-seed--idp"
              ? JSON.stringify({
                  success: true,
                  processed: arg?.users?.length ?? 0,
                  created: arg?.users?.length ?? 0,
                  updated: 0,
                  skipped: 0,
                  errors: [],
                })
              : '{"success":true,"deleted":1}',
          success: true,
        }),
    );

    const result = await runApplyCommand(["--machine-user", "manager", "--json"]);

    expect(result.exitCode).toBe(0);
    const idpCalls = workflow.runScript.mock.calls
      .map(
        ([options]) =>
          options as { name: string; arg?: { users?: unknown[]; offset?: number; total?: number } },
      )
      .filter((options) => options.name === "tailor-seed-idp-seed--idp");
    expect(idpCalls.map((options) => options.arg?.users?.length)).toEqual([25, 25, 1]);
    expect(idpCalls.map((options) => options.arg?.offset)).toEqual([0, 25, 50]);
    expect(idpCalls.map((options) => options.arg?.total)).toEqual([51, 51, 51]);
    const loggedLines = logger.log.mock.calls.map(([line]) => String(line));
    expect(loggedLines.some((line) => line.includes("Split into 3 chunks"))).toBe(true);
    expect(loggedLines.some((line) => line.includes("Chunk 1/3: 25 rows"))).toBe(true);
    expect(loggedLines.some((line) => line.includes("Chunk 2/3: 25 rows"))).toBe(true);
    expect(loggedLines.some((line) => line.includes("Chunk 3/3: 1 rows"))).toBe(true);
    expect(logger.out).toHaveBeenCalledWith({ success: true, processed: { _User: 51 } });
  });

  test("reports the processed counts before rethrowing when the _User workflow cannot be registered", async () => {
    const rows = Array.from({ length: 3 }, (_, i) => ({ name: `user-${i}` }));
    jsonl.loadLocatedSeedRows.mockReturnValue(locatedUserRows(rows));
    const setupError = new Error("permission denied: create workflow");
    sdk.withScriptWorkflow.mockRejectedValue(setupError);

    const result = await runApplyCommand(["--machine-user", "manager", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.error).toBe(setupError);
    expect(logger.out).toHaveBeenCalledWith({ success: false, processed: {} });
  });

  test("reports confirmed progress before rethrowing a _User chunk transport error", async () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({ name: `user-${i}` }));
    jsonl.loadLocatedSeedRows.mockReturnValue(locatedUserRows(rows));
    const transportError = new Error("[deadline_exceeded] context deadline exceeded");
    let idpCallCount = 0;
    workflow.runScript.mockImplementation(
      ({ name, arg }: { name: string; arg?: { users?: unknown[] } }) => {
        if (name !== "tailor-seed-idp-seed--idp") {
          return Promise.resolve({
            error: undefined,
            logs: "",
            result: '{"success":true,"deleted":1}',
            success: true,
          });
        }
        idpCallCount += 1;
        if (idpCallCount > 1) {
          return Promise.reject(transportError);
        }
        return Promise.resolve({
          error: undefined,
          logs: "",
          result: JSON.stringify({
            success: true,
            processed: arg?.users?.length ?? 0,
            created: arg?.users?.length ?? 0,
            updated: 0,
            skipped: 0,
            errors: [],
          }),
          success: true,
        });
      },
    );

    const result = await runApplyCommand(["--machine-user", "manager", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(result.error).toBe(transportError);
    expect(logger.out).toHaveBeenCalledWith({ success: false, processed: { _User: 25 } });
    const warnedLines = logger.warn.mock.calls.map(([line]) => String(line));
    expect(
      warnedLines.some(
        (line) =>
          line.includes("25/30") &&
          line.includes("re-run the same command narrowed to `_User` with `--upsert`"),
      ),
    ).toBe(true);
  });

  test("continues after a known _User row failure and reports confirmed totals", async () => {
    const rows = Array.from({ length: 51 }, (_, i) => ({ name: `user-${i}` }));
    jsonl.loadLocatedSeedRows.mockReturnValue(locatedUserRows(rows));
    let idpCallCount = 0;
    workflow.runScript.mockImplementation(
      ({ name, arg }: { name: string; arg?: { users?: unknown[] } }) => {
        if (name !== "tailor-seed-idp-seed--idp") {
          return Promise.resolve({
            error: undefined,
            logs: "",
            result: '{"success":true,"deleted":1}',
            success: true,
          });
        }
        idpCallCount += 1;
        const rowCount = arg?.users?.length ?? 0;
        const hasRowFailure = idpCallCount === 2;
        const processed = hasRowFailure ? rowCount - 1 : rowCount;
        return Promise.resolve({
          error: undefined,
          logs: "",
          result: JSON.stringify({
            success: !hasRowFailure,
            processed,
            created: processed,
            updated: 0,
            skipped: 0,
            errors: hasRowFailure ? ["Row 27 (user-26): create failed"] : [],
          }),
          success: true,
        });
      },
    );

    const result = await runApplyCommand(["--machine-user", "manager", "--json"]);

    expect(result.exitCode).toBe(1);
    expect(idpCallCount).toBe(3);
    expect(logger.out).toHaveBeenCalledWith({ success: false, processed: { _User: 50 } });
  });

  test("stops and reports progress when a _User chunk execution fails without a result", async () => {
    const rows = Array.from({ length: 51 }, (_, i) => ({ name: `user-${i}` }));
    jsonl.loadLocatedSeedRows.mockReturnValue(locatedUserRows(rows));
    let idpCallCount = 0;
    workflow.runScript.mockImplementation(
      ({ name, arg }: { name: string; arg?: { users?: unknown[] } }) => {
        if (name !== "tailor-seed-idp-seed--idp") {
          return Promise.resolve({
            error: undefined,
            logs: "",
            result: '{"success":true,"deleted":1}',
            success: true,
          });
        }
        idpCallCount += 1;
        if (idpCallCount > 1) {
          return Promise.resolve({
            error: "execution failed",
            logs: "",
            result: "",
            success: false,
          });
        }
        return Promise.resolve({
          error: undefined,
          logs: "",
          result: JSON.stringify({
            success: true,
            processed: arg?.users?.length ?? 0,
            created: arg?.users?.length ?? 0,
            updated: 0,
            skipped: 0,
            errors: [],
          }),
          success: true,
        });
      },
    );

    const result = await runApplyCommand(["--machine-user", "manager"]);

    expect(result.exitCode).toBe(1);
    expect(idpCallCount).toBe(2);
    const warnedLines = logger.warn.mock.calls.map(([line]) => String(line));
    expect(
      warnedLines.some(
        (line) =>
          line.includes("25/51") &&
          line.includes("re-run the same command narrowed to `_User` with `--upsert`"),
      ),
    ).toBe(true);
  });

  test("stops and reports progress when a _User chunk returns an unparseable result", async () => {
    const rows = Array.from({ length: 51 }, (_, i) => ({ name: `user-${i}` }));
    jsonl.loadLocatedSeedRows.mockReturnValue(locatedUserRows(rows));
    let idpCallCount = 0;
    workflow.runScript.mockImplementation(
      ({ name, arg }: { name: string; arg?: { users?: unknown[] } }) => {
        if (name !== "tailor-seed-idp-seed--idp") {
          return Promise.resolve({
            error: undefined,
            logs: "",
            result: '{"success":true,"deleted":1}',
            success: true,
          });
        }
        idpCallCount += 1;
        if (idpCallCount > 1) {
          return Promise.resolve({
            error: undefined,
            logs: "",
            result: "not-json",
            success: true,
          });
        }
        return Promise.resolve({
          error: undefined,
          logs: "",
          result: JSON.stringify({
            success: true,
            processed: arg?.users?.length ?? 0,
            created: arg?.users?.length ?? 0,
            updated: 0,
            skipped: 0,
            errors: [],
          }),
          success: true,
        });
      },
    );

    const result = await runApplyCommand(["--machine-user", "manager"]);

    expect(result.exitCode).toBe(1);
    expect(idpCallCount).toBe(2);
    const warnedLines = logger.warn.mock.calls.map(([line]) => String(line));
    expect(warnedLines.some((line) => line.includes("25/51"))).toBe(true);
  });

  test("runs as the machine user the seed context resolves, owned by the context's application", async () => {
    const base = await sdk.loadSeedContext();
    sdk.loadSeedContext.mockResolvedValue({
      ...base,
      appName: undefined,
      resolveMachineUser: (machineUser: string) => ({
        namespace: "partner-auth",
        machineUserName: machineUser.replace(/^.*\//, ""),
      }),
    });
    jsonl.loadSeedData.mockImplementation((_dataDir: string, typeNames: string[]) =>
      Object.fromEntries(typeNames.map((typeName) => [typeName, [{ id: "u1" }]])),
    );
    sdk.bundleSeedScript.mockResolvedValue({
      bundledCode: "code",
      namespace: "tailordb",
      typesIncluded: ["User"],
    });
    sdk.chunkSeedData.mockReturnValue([{ data: { User: [{ id: "u1" }] }, order: ["User"] }]);

    const result = await runApplyCommand(["--machine-user", "partner-auth/admin", "--skip-idp"]);

    expect(result.exitCode).toBe(0);
    expect(sdk.show).not.toHaveBeenCalled();
    expect(sdk.withScriptWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({
        invoker: { namespace: "partner-auth", machineUserName: "admin" },
        appName: undefined,
      }),
      expect.any(Function),
    );
  });

  test("passes --upsert through to the TailorDB and IdP seed scripts", async () => {
    jsonl.loadSeedData.mockImplementation((_dataDir: string, typeNames: string[]) =>
      Object.fromEntries(typeNames.map((typeName) => [typeName, [{ id: "u1" }]])),
    );
    sdk.bundleSeedScript.mockResolvedValue({
      bundledCode: "code",
      namespace: "tailordb",
      typesIncluded: ["User"],
    });
    sdk.chunkSeedData.mockReturnValue([{ data: { User: [{ id: "u1" }] }, order: ["User"] }]);
    workflow.runScript.mockImplementation(({ name }: { name: string }) =>
      Promise.resolve({
        error: undefined,
        logs: "",
        result:
          name === "tailor-seed-idp-seed--idp"
            ? '{"success":true,"processed":1,"created":0,"updated":1,"skipped":0,"errors":[]}'
            : '{"success":true,"processed":{"User":{"inserted":0,"updated":1,"skipped":0}},"errors":[]}',
        success: true,
      }),
    );

    await runApply(["--upsert", "--json"]);

    expect(logger.out).toHaveBeenCalledWith({ success: true, processed: { User: 1, _User: 1 } });
    expect(sdk.withScriptWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ name: "tailor-seed-tailordb--tailordb", code: "code" }),
      expect.any(Function),
    );
    expect(workflow.runScript).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "tailor-seed-tailordb--tailordb",
        arg: expect.objectContaining({ upsert: true }),
      }),
    );
    expect(workflow.runScript).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "tailor-seed-idp-seed--idp",
        arg: expect.objectContaining({ upsert: true }),
      }),
    );
  });

  test("bundles the TailorDB seed script with the build options of the config", async () => {
    sdk.loadSeedContext.mockResolvedValue({
      config: { path: "/workspace/tailor.config.ts", buildOptions: { inlineSourcemap: false } },
      distPath: "/seed",
      idpUser: undefined,
      machineUserName: undefined,
      namespaces: [
        {
          dependencies: { User: [] },
          namespace: "tailordb",
          requiredFields: { User: [] },
          selfRefTypes: [],
          types: ["User"],
        },
      ],
    });
    jsonl.loadSeedData.mockImplementation(() => ({ User: [{ id: "u1" }] }));
    sdk.bundleSeedScript.mockResolvedValue({
      bundledCode: "code",
      namespace: "tailordb",
      typesIncluded: ["User"],
    });
    sdk.chunkSeedData.mockReturnValue([{ data: { User: [{ id: "u1" }] }, order: ["User"] }]);
    workflow.runScript.mockResolvedValue({
      error: undefined,
      logs: "",
      result: '{"success":true,"processed":{},"errors":[]}',
      success: true,
    });

    await runApply(["--skip-idp"]);

    expect(sdk.bundleSeedScript).toHaveBeenCalledWith(
      "tailordb",
      ["User"],
      "/workspace",
      expect.objectContaining({ inlineSourcemap: false }),
    );
  });

  test("stops running the remaining TailorDB chunks after one fails", async () => {
    jsonl.loadSeedData.mockImplementation((_dataDir: string, typeNames: string[]) =>
      Object.fromEntries(typeNames.map((typeName) => [typeName, [{ id: "u1" }]])),
    );
    sdk.bundleSeedScript.mockResolvedValue({
      bundledCode: "code",
      namespace: "tailordb",
      typesIncluded: ["User"],
    });
    sdk.chunkSeedData.mockReturnValue([
      { data: { User: [{ id: "u1" }] }, order: ["User"], index: 0 },
      { data: { User: [{ id: "u2" }] }, order: ["User"], index: 1 },
    ]);
    workflow.runScript.mockResolvedValue({
      error: undefined,
      logs: "",
      result: '{"success":false,"processed":{},"errors":["User: duplicate id"]}',
      success: true,
    });

    const result = await runApplyCommand(["--machine-user", "manager", "--skip-idp"]);

    expect(result.exitCode).toBe(1);
    expect(workflow.runScript).toHaveBeenCalledTimes(1);
  });

  test("sorts a self-referencing table's full record set before it reaches chunkSeedData", async () => {
    // Dumped rows are ordered by uuid `id`, so a child can be listed before
    // the parent it references. chunkSeedData splits purely by byte size
    // with no dependency awareness, and the generated script can only
    // reorder records within a single chunk it receives — so the table must
    // already be parent-before-child before chunking, not after.
    sdk.loadSeedContext.mockResolvedValue({
      config: { path: "/workspace/tailor.config.ts" },
      distPath: "/seed",
      idpUser: undefined,
      machineUserName: undefined,
      namespaces: [
        {
          dependencies: { Category: [] },
          namespace: "tailordb",
          requiredFields: { Category: [] },
          selfRefFields: { Category: ["parentId"] },
          selfRefTypes: ["Category"],
          types: ["Category"],
        },
      ],
    });
    jsonl.loadSeedData.mockImplementation(() => ({
      Category: [
        { id: "child", parentId: "parent" },
        { id: "parent", parentId: null },
      ],
    }));
    sdk.bundleSeedScript.mockResolvedValue({
      bundledCode: "code",
      namespace: "tailordb",
      typesIncluded: ["Category"],
    });
    sdk.chunkSeedData.mockReturnValue([
      { data: { Category: [{ id: "parent" }, { id: "child" }] }, order: ["Category"] },
    ]);
    workflow.runScript.mockResolvedValue({
      error: undefined,
      logs: "",
      result:
        '{"success":true,"processed":{"Category":{"inserted":2,"updated":0,"skipped":0}},"errors":[]}',
      success: true,
    });

    await runApply([]);

    expect(sdk.chunkSeedData).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          Category: [
            { id: "parent", parentId: null },
            { id: "child", parentId: "parent" },
          ],
        },
      }),
    );
  });

  test("deletes listed IdP users in row-count chunks and reports the total", async () => {
    const users = Array.from({ length: 30 }, (_, i) => ({ id: `id-${i}`, name: `user-${i}` }));
    workflow.runScript.mockImplementation(
      ({ name, arg }: { name: string; arg?: { users?: unknown[] } }) =>
        Promise.resolve({
          error: undefined,
          logs: "",
          result: idpScriptResult(name, users, arg?.users),
          success: true,
        }),
    );

    await runApply(["--truncate", "--yes", "_User"]);

    const truncateCalls = workflow.runScript.mock.calls
      .map(
        ([options]) =>
          options as {
            name: string;
            arg?: { users?: IdpUserRef[]; offset?: number; total?: number };
          },
      )
      .filter((options) => options.name === "tailor-seed-idp-truncate--idp");
    expect(truncateCalls.map((options) => options.arg?.users)).toEqual([
      users.slice(0, 25),
      users.slice(25),
    ]);
    expect(truncateCalls.map((options) => options.arg?.offset)).toEqual([0, 25]);
    expect(truncateCalls.map((options) => options.arg?.total)).toEqual([30, 30]);
    const loggedLines = logger.log.mock.calls.map(([line]) => String(line));
    expect(loggedLines.some((line) => line.includes("Split into 2 chunks"))).toBe(true);
    expect(loggedLines.some((line) => line.includes("Chunk 2/2: 5 users"))).toBe(true);
    expect(loggedLines.some((line) => line.includes("✓ _User: 30 users deleted"))).toBe(true);
  });

  test("reports confirmed progress before rethrowing an IdP truncate transport error", async () => {
    const users = Array.from({ length: 30 }, (_, i) => ({ id: `id-${i}`, name: `user-${i}` }));
    const transportError = new Error("[deadline_exceeded] context deadline exceeded");
    let truncateCallCount = 0;
    workflow.runScript.mockImplementation(
      ({ name, arg }: { name: string; arg?: { users?: unknown[] } }) => {
        if (name === "tailor-seed-idp-truncate--idp") {
          truncateCallCount += 1;
          if (truncateCallCount > 1) {
            return Promise.reject(transportError);
          }
        }
        return Promise.resolve({
          error: undefined,
          logs: "",
          result: idpScriptResult(name, users, arg?.users),
          success: true,
        });
      },
    );

    const result = await runApplyCommand([
      "--machine-user",
      "manager",
      "--truncate",
      "--yes",
      "_User",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.error).toBe(transportError);
    const warnedLines = logger.warn.mock.calls.map(([line]) => String(line));
    expect(
      warnedLines.some(
        (line) =>
          line.includes("25/30 users confirmed deleted before the failure") &&
          line.includes("re-run the same command to retry safely"),
      ),
    ).toBe(true);
  });

  test("reports confirmed progress when an IdP truncate chunk has an unknown outcome", async () => {
    const users = Array.from({ length: 30 }, (_, i) => ({ id: `id-${i}`, name: `user-${i}` }));
    let truncateCallCount = 0;
    workflow.runScript.mockImplementation(
      ({ name, arg }: { name: string; arg?: { users?: unknown[] } }) => {
        if (name === "tailor-seed-idp-truncate--idp") {
          truncateCallCount += 1;
          if (truncateCallCount > 1) {
            return Promise.resolve({
              error: "execution failed",
              logs: "",
              result: "",
              success: false,
            });
          }
        }
        return Promise.resolve({
          error: undefined,
          logs: "",
          result: idpScriptResult(name, users, arg?.users),
          success: true,
        });
      },
    );

    const result = await runApplyCommand([
      "--machine-user",
      "manager",
      "--truncate",
      "--yes",
      "_User",
    ]);

    expect(result.exitCode).toBe(1);
    expect(truncateCallCount).toBe(2);
    const warnedLines = logger.warn.mock.calls.map(([line]) => String(line));
    expect(
      warnedLines.some(
        (line) =>
          line.includes("25/30 users confirmed deleted before the failure") &&
          line.includes("re-run the same command to retry safely"),
      ),
    ).toBe(true);
  });

  test("counts users that were already gone as deleted", async () => {
    const users = [
      { id: "1", name: "Ada" },
      { id: "ghost", name: "ghost@example.com" },
    ];
    workflow.runScript.mockImplementation(({ name }: { name: string }) =>
      Promise.resolve({
        error: undefined,
        logs: "",
        result:
          name === "tailor-seed-idp-truncate--idp"
            ? JSON.stringify({ success: true, deleted: 1, notFound: 1, total: 2, errors: [] })
            : idpScriptResult(name, users),
        success: true,
      }),
    );

    await runApply(["--truncate", "--yes", "_User"]);

    const loggedLines = logger.log.mock.calls.map(([line]) => String(line));
    expect(
      loggedLines.some((line) => line.includes("✓ _User: 1 users deleted, 1 already deleted")),
    ).toBe(true);
  });

  test("skips the delete script when the IdP has no users", async () => {
    workflow.runScript.mockImplementation(({ name }: { name: string }) =>
      Promise.resolve({
        error: undefined,
        logs: "",
        result: idpScriptResult(name, []),
        success: true,
      }),
    );

    await runApply(["--truncate", "--yes", "_User"]);

    const scriptNames = workflow.runScript.mock.calls.map(
      ([options]) => (options as { name: string }).name,
    );
    expect(scriptNames).toEqual(["tailor-seed-idp-list--idp", "tailor-seed-idp-seed--idp"]);
  });

  test("fails truncation when the listing script returns no user list", async () => {
    workflow.runScript.mockImplementation(({ name }: { name: string }) =>
      Promise.resolve({
        error: undefined,
        logs: "",
        result:
          name === "tailor-seed-idp-list--idp" ? '{"success":true}' : idpScriptResult(name, []),
        success: true,
      }),
    );

    const result = await runApplyCommand([
      "--machine-user",
      "manager",
      "--truncate",
      "--yes",
      "_User",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.error).toEqual(new Error("IdP user truncation failed."));
    const scriptNames = workflow.runScript.mock.calls.map(
      ([options]) => (options as { name: string }).name,
    );
    expect(scriptNames).toEqual(["tailor-seed-idp-list--idp"]);
  });

  test("rejects an @tailor-platform/sdk that lacks the IdP user listing script", async () => {
    sdk.loadSeedContext.mockResolvedValueOnce({
      config: { path: "/workspace/tailor.config.ts" },
      distPath: "/seed",
      idpUser: {
        idpNamespace: "idp",
        seedScriptCode: "seed-user-code",
        truncateScriptCode: "truncate-user-code",
      },
      machineUserName: undefined,
      namespaces: [],
    });

    const result = await runApplyCommand([
      "--machine-user",
      "manager",
      "--truncate",
      "--yes",
      "_User",
    ]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("does not provide the IdP user listing script");
    expect(workflow.runScript).not.toHaveBeenCalled();
  });

  test("fails truncation and skips seeding when a delete chunk reports errors", async () => {
    const users = Array.from({ length: 30 }, (_, i) => ({ id: `id-${i}`, name: `user-${i}` }));
    let truncateCallCount = 0;
    workflow.runScript.mockImplementation(
      ({ name, arg }: { name: string; arg?: { users?: unknown[] } }) => {
        if (name === "tailor-seed-idp-truncate--idp") {
          truncateCallCount += 1;
        }
        const failing = name === "tailor-seed-idp-truncate--idp" && truncateCallCount === 1;
        return Promise.resolve({
          error: undefined,
          logs: "",
          result: failing
            ? JSON.stringify({
                success: false,
                deleted: 22,
                notFound: 2,
                total: 25,
                errors: ["User id-3 (user-3): permission denied"],
              })
            : idpScriptResult(name, users, arg?.users),
          success: true,
        });
      },
    );

    const result = await runApplyCommand([
      "--machine-user",
      "manager",
      "--truncate",
      "--yes",
      "_User",
    ]);

    expect(result.exitCode).toBe(1);
    expect(result.error).toEqual(new Error("IdP user truncation failed."));
    expect(truncateCallCount).toBe(2);
    const scriptNames = workflow.runScript.mock.calls.map(
      ([options]) => (options as { name: string }).name,
    );
    expect(scriptNames).not.toContain("tailor-seed-idp-seed--idp");
    const erroredLines = logger.error.mock.calls.map(([line]) => String(line));
    expect(
      erroredLines.some((line) => line.includes("User id-3 (user-3): permission denied")),
    ).toBe(true);
    const loggedLines = logger.log.mock.calls.map(([line]) => String(line));
    expect(loggedLines.some((line) => line.includes("✓ _User"))).toBe(false);
    const warnedLines = logger.warn.mock.calls.map(([line]) => String(line));
    expect(
      warnedLines.some((line) => line.includes("27 users deleted, 2 already deleted, 1 failed")),
    ).toBe(true);
  });
});

describe("seedApplyCommand with seedPlugin directory options and defaults", () => {
  async function configure(overrides: Record<string, unknown>) {
    const context = await sdk.loadSeedContext();
    sdk.loadSeedContext.mockResolvedValue({ ...context, ...overrides });
  }

  function tailordbUpserts(): unknown[] {
    return workflow.runScript.mock.calls
      .map(([call]) => call as { name: string; arg: { upsert?: boolean } })
      .filter(({ name }) => name === "tailor-seed-tailordb--tailordb")
      .map(({ arg }) => arg.upsert);
  }

  beforeEach(() => {
    datasets.selectDatasets.mockReturnValue({
      names: ["master", "local"],
      dirs: ["/seed/data/master", "/seed/data/local"],
    });
    jsonl.loadSeedData.mockImplementation((_dirs: string[], typeNames: string[]) =>
      Object.fromEntries(typeNames.map((typeName) => [typeName, [{ id: "u1" }]])),
    );
    sdk.bundleSeedScript.mockResolvedValue({
      bundledCode: "code",
      namespace: "tailordb",
      typesIncluded: ["User"],
    });
    sdk.chunkSeedData.mockReturnValue([{ data: { User: [{ id: "u1" }] }, order: ["User"] }]);
    workflow.runScript.mockImplementation(() =>
      Promise.resolve({
        error: undefined,
        logs: "",
        result: '{"success":true,"processed":{"User":{"inserted":1,"updated":0,"skipped":0}}}',
        success: true,
      }),
    );
  });

  test("seeds each run of directories with the upsert setting of its directories, in order", async () => {
    await configure({ directoryOptions: { master: { upsert: true } } });

    await runApply(["--skip-idp", "--dataset", "master", "--dataset", "local", "--no-base"]);

    expect(jsonl.loadSeedData).toHaveBeenNthCalledWith(
      2,
      ["/seed/data/master"],
      ["User"],
      expect.objectContaining({ requireId: true }),
    );
    expect(jsonl.loadSeedData).toHaveBeenNthCalledWith(
      3,
      ["/seed/data/local"],
      ["User"],
      expect.objectContaining({ requireId: false }),
    );
    expect(tailordbUpserts()).toEqual([true, false]);
  });

  test("checks that no id is defined in two directories before seeding runs separately", async () => {
    await configure({ directoryOptions: { master: { upsert: true } } });

    await runApply(["--skip-idp", "--dataset", "master", "--dataset", "local", "--no-base"]);

    expect(jsonl.loadSeedData.mock.calls[0]).toEqual([
      ["/seed/data/master", "/seed/data/local"],
      ["User"],
    ]);
  });

  test("seeds a table before the tables that reference it, whichever directory each row comes from", async () => {
    await configure({
      directoryOptions: { master: { upsert: true } },
      namespaces: [
        {
          namespace: "tailordb",
          types: ["Item", "ItemValuation"],
          dependencies: { Item: [], ItemValuation: ["Item"] },
          selfRefTypes: [],
          requiredFields: { Item: [], ItemValuation: [] },
        },
      ],
    });
    jsonl.loadSeedData.mockImplementation((dirs: string[], typeNames: string[]) =>
      Object.fromEntries(
        typeNames.map((typeName) => [
          typeName,
          dirs.flatMap((dir) => {
            if (dir.endsWith("/master") && typeName === "ItemValuation") return [{ id: "v1" }];
            if (dir.endsWith("/local") && typeName === "Item") return [{ id: "i1" }];
            return [];
          }),
        ]),
      ),
    );
    sdk.chunkSeedData.mockImplementation(
      ({ data, order }: { data: Record<string, unknown[]>; order: string[] }) => [
        { index: 0, data, order: order.filter((type) => data[type]?.length) },
      ],
    );

    await runApply(["--skip-idp", "--dataset", "master", "--dataset", "local", "--no-base"]);

    const seeded = workflow.runScript.mock.calls
      .map(([call]) => call as { name: string; arg: { order: string[]; upsert: boolean } })
      .filter(({ name }) => name === "tailor-seed-tailordb--tailordb")
      .map(({ arg }) => [arg.order, arg.upsert]);
    expect(seeded).toEqual([
      [["Item"], false],
      [["ItemValuation"], true],
    ]);
  });

  test("seeds a parent row before the child that references it when they come from different directories", async () => {
    await configure({
      directoryOptions: { master: { upsert: true } },
      namespaces: [
        {
          namespace: "tailordb",
          types: ["Category"],
          dependencies: { Category: [] },
          selfRefTypes: ["Category"],
          selfRefFields: { Category: ["parentId"] },
          requiredFields: { Category: [] },
        },
      ],
    });
    jsonl.loadSeedData.mockImplementation((dirs: string[]) => ({
      Category: dirs.flatMap((dir): { id: string; parentId: string | null }[] => {
        if (dir.endsWith("/master")) return [{ id: "child", parentId: "parent" }];
        if (dir.endsWith("/local")) return [{ id: "parent", parentId: null }];
        return [];
      }),
    }));
    sdk.chunkSeedData.mockImplementation(
      ({ data, order }: { data: Record<string, unknown[]>; order: string[] }) => [
        { index: 0, data, order },
      ],
    );

    await runApply(["--skip-idp", "--dataset", "master", "--dataset", "local", "--no-base"]);

    const seeded = workflow.runScript.mock.calls
      .map(
        ([call]) =>
          call as { name: string; arg: { data: Record<string, unknown[]>; upsert: boolean } },
      )
      .filter(({ name }) => name === "tailor-seed-tailordb--tailordb")
      .map(({ arg }) => [arg.data.Category, arg.upsert]);
    expect(seeded).toEqual([
      [[{ id: "parent", parentId: null }], false],
      [[{ id: "child", parentId: "parent" }], true],
    ]);
  });

  test("seeds directories with the same upsert setting together", async () => {
    await configure({ defaults: { upsert: true } });

    await runApply(["--skip-idp"]);

    expect(jsonl.loadSeedData).toHaveBeenCalledTimes(1);
    expect(jsonl.loadSeedData).toHaveBeenCalledWith(
      ["/seed/data", "/seed/data/master", "/seed/data/local"],
      ["User"],
      expect.objectContaining({ requireId: true }),
    );
    expect(tailordbUpserts()).toEqual([true]);
  });

  test.each([true, false])("lets --upsert=%s override the directory options", async (flag) => {
    await configure({ directoryOptions: { master: { upsert: !flag } } });

    await runApply(["--skip-idp", `--upsert=${flag}`]);

    expect(tailordbUpserts()).toEqual([flag]);
  });

  test("truncates by default when defaults.truncate is set, unless --truncate=false", async () => {
    await configure({ defaults: { truncate: true } });

    await runApply(["--yes", "--skip-idp"]);
    expect(sdk.truncate).toHaveBeenCalledWith(expect.objectContaining({ all: true }));

    sdk.truncate.mockClear();
    await runApply(["--skip-idp", "--truncate=false"]);
    expect(sdk.truncate).not.toHaveBeenCalled();
  });

  test("skips the IdP user by default when defaults.skipIdp is set, unless --skip-idp=false", async () => {
    await configure({ defaults: { skipIdp: true } });

    await runApply([]);
    expect(workflow.runScript).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "tailor-seed-idp-seed--idp" }),
    );

    await runApply(["--skip-idp=false"]);
    expect(workflow.runScript).toHaveBeenCalledWith(
      expect.objectContaining({ name: "tailor-seed-idp-seed--idp" }),
    );
  });

  test("seeds an explicitly named _User despite defaults.skipIdp", async () => {
    await configure({ defaults: { skipIdp: true } });

    await runApply(["_User"]);

    expect(workflow.runScript).toHaveBeenCalledWith(
      expect.objectContaining({ name: "tailor-seed-idp-seed--idp" }),
    );
  });

  test("leaves the base data out by default when defaults.noBase is set", async () => {
    await configure({ defaults: { noBase: true } });

    await runApply(["--skip-idp"]);

    expect(jsonl.loadSeedData).toHaveBeenCalledWith(
      ["/seed/data/master", "/seed/data/local"],
      ["User"],
      expect.anything(),
    );
  });

  test("stops seeding the IdP user rows of later directories after a chunk of unknown outcome", async () => {
    await configure({ directoryOptions: { master: { upsert: true } } });
    jsonl.loadLocatedSeedRows.mockReturnValue([
      { row: { name: "Ada" }, location: { file: "/seed/data/master/_User.jsonl", line: 1 } },
      { row: { name: "Bob" }, location: { file: "/seed/data/local/_User.jsonl", line: 1 } },
    ]);
    workflow.runScript.mockImplementation(({ name }: { name: string }) =>
      Promise.resolve(
        name === "tailor-seed-idp-seed--idp"
          ? { error: "execution failed", logs: "", result: "", success: false }
          : {
              error: undefined,
              logs: "",
              result:
                '{"success":true,"processed":{"User":{"inserted":1,"updated":0,"skipped":0}}}',
              success: true,
            },
      ),
    );

    const result = await runApplyCommand(["--machine-user", "manager", "--no-base"]);

    expect(result.exitCode).toBe(1);
    const idpCalls = workflow.runScript.mock.calls.filter(
      ([call]) => (call as { name: string }).name === "tailor-seed-idp-seed--idp",
    );
    expect(idpCalls).toHaveLength(1);
  });

  test("continues seeding the IdP user rows of later directories after a known row failure", async () => {
    await configure({ directoryOptions: { master: { upsert: true } } });
    jsonl.loadLocatedSeedRows.mockReturnValue([
      { row: { name: "Ada" }, location: { file: "/seed/data/master/_User.jsonl", line: 1 } },
      { row: { name: "Bob" }, location: { file: "/seed/data/local/_User.jsonl", line: 1 } },
    ]);
    workflow.runScript.mockImplementation(({ name }: { name: string }) =>
      Promise.resolve({
        error: undefined,
        logs: "",
        result:
          name === "tailor-seed-idp-seed--idp"
            ? '{"success":false,"processed":0,"created":0,"updated":0,"skipped":0,"errors":["Row 1 failed"]}'
            : '{"success":true,"processed":{"User":{"inserted":1,"updated":0,"skipped":0}}}',
        success: true,
      }),
    );

    await runApplyCommand(["--machine-user", "manager", "--no-base"]);

    const idpCalls = workflow.runScript.mock.calls.filter(
      ([call]) => (call as { name: string }).name === "tailor-seed-idp-seed--idp",
    );
    expect(idpCalls).toHaveLength(2);
  });

  test("seeds the IdP user rows of a directory that upserts with upsert", async () => {
    await configure({ directoryOptions: { master: { upsert: true } } });
    jsonl.loadLocatedSeedRows.mockReturnValue([
      { row: { name: "Ada" }, location: { file: "/seed/data/master/_User.jsonl", line: 1 } },
      { row: { name: "Bob" }, location: { file: "/seed/data/local/_User.jsonl", line: 1 } },
    ]);

    await runApply(["--no-base"]);

    const idpUpserts = workflow.runScript.mock.calls
      .map(([call]) => call as { name: string; arg: { upsert?: boolean; users?: unknown[] } })
      .filter(({ name }) => name === "tailor-seed-idp-seed--idp")
      .map(({ arg }) => [arg.upsert, arg.users?.length]);
    expect(idpUpserts).toEqual([
      [true, 1],
      [false, 1],
    ]);
  });
});

describe("seedApplyCommand with a table name several namespaces define", () => {
  beforeEach(() => {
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
    jsonl.loadSeedData.mockImplementation((_dataDirs: string[], entities: string[]) =>
      Object.fromEntries(entities.map((entity) => [entity, [{ id: entity }]])),
    );
    sdk.bundleSeedScript.mockResolvedValue({
      bundledCode: "code",
      namespace: "tailordb",
      typesIncluded: ["Customer"],
    });
    sdk.chunkSeedData.mockImplementation(({ data, order }: { data: unknown; order: string[] }) => [
      { index: 0, data, order },
    ]);
    workflow.runScript.mockResolvedValue({
      error: undefined,
      logs: "",
      result:
        '{"success":true,"processed":{"Customer":{"inserted":1,"updated":0,"skipped":0}},"errors":[]}',
      success: true,
    });
  });

  test("seeds each namespace's table from its own data file", async () => {
    await runApply(["--json"]);

    expect(sdk.loadSeedContext).toHaveBeenCalledWith(
      expect.objectContaining({ allowSharedTableNames: true }),
    );
    expect(workflow.runScript).toHaveBeenCalledWith({
      name: "tailor-seed-tailordb--crm-db",
      arg: expect.objectContaining({ data: { Customer: [{ id: "crm-db.Customer" }] } }),
    });
    expect(logger.out).toHaveBeenCalledWith({
      success: true,
      processed: { "shop-db.Customer": 1, "crm-db.Customer": 1 },
    });
  });

  test("seeds only the table an entity name selects", async () => {
    await runApply(["crm-db.Customer"]);

    expect(workflow.runScript).toHaveBeenCalledTimes(1);
    expect(workflow.runScript).toHaveBeenCalledWith(
      expect.objectContaining({ name: "tailor-seed-tailordb--crm-db" }),
    );
  });

  test("truncates the tables of the entities it is given in their own namespaces", async () => {
    await runApply(["--truncate", "--yes", "crm-db.Customer"]);

    expect(sdk.truncate).toHaveBeenCalledTimes(1);
    expect(sdk.truncate).toHaveBeenCalledWith({
      configPath: undefined,
      profile: undefined,
      workspaceId: undefined,
      namespace: "crm-db",
      tables: ["Customer"],
      onProgress: sdk.printTruncateProgress,
    });
  });
});

describe("users of several IdPs", () => {
  const idpOf = (name: string) => ({
    entityName: `${name}._User`,
    idpNamespace: name,
    seedScriptCode: `seed-${name}`,
    listScriptCode: `list-${name}`,
    truncateScriptCode: `truncate-${name}`,
  });

  beforeEach(() => {
    sdk.loadSeedContext.mockResolvedValue({
      config: { path: "/workspace/tailor.config.ts" },
      distPath: "/seed",
      idpUser: null,
      idpUsers: [idpOf("shop-idp"), idpOf("crm-idp")],
      machineUserName: undefined,
      namespaces: [],
    });
    jsonl.loadLocatedSeedRows.mockImplementation((_dirs: string[], entity: string) =>
      locatedUserRows([{ name: `alice@${entity}` }]),
    );
    workflow.runScript.mockImplementation(({ name }: { name: string }) =>
      Promise.resolve({
        error: undefined,
        logs: "",
        result: name.includes("idp-list")
          ? '{"success":true,"users":[{"id":"1","name":"Ada"}]}'
          : '{"success":true,"processed":1,"deleted":1}',
        success: true,
      }),
    );
  });

  const ranScripts = () => workflow.runScript.mock.calls.map(([{ name }]) => name);

  test("seeds each IdP from its own data file", async () => {
    await runApply(["--json"]);

    expect(sdk.loadSeedContext).toHaveBeenCalledWith(
      expect.objectContaining({ allowSeveralIdps: true }),
    );
    expect(seedModule.hookSeedRows).toHaveBeenCalledWith(
      expect.objectContaining({ table: "crm-idp._User" }),
    );
    expect(sdk.withScriptWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ name: "tailor-seed-idp-seed--crm-idp", code: "seed-crm-idp" }),
      expect.any(Function),
    );
    expect(workflow.runScript).toHaveBeenCalledWith({
      name: "tailor-seed-idp-seed--crm-idp",
      arg: expect.objectContaining({
        users: [expect.objectContaining({ name: "alice@crm-idp._User" })],
      }),
    });
    expect(logger.out).toHaveBeenCalledWith({
      success: true,
      processed: { "shop-idp._User": 1, "crm-idp._User": 1 },
    });
  });

  test("truncates and seeds only the named IdP, overriding a configured skipIdp", async () => {
    sdk.loadSeedContext.mockResolvedValue({
      ...(await sdk.loadSeedContext()),
      defaults: { skipIdp: true },
    });

    await runApply(["crm-idp._User", "--truncate", "--yes"]);

    expect(ranScripts()).toEqual([
      "tailor-seed-idp-list--crm-idp",
      "tailor-seed-idp-truncate--crm-idp",
      "tailor-seed-idp-seed--crm-idp",
    ]);
  });

  test("truncates every IdP by default", async () => {
    await runApply(["--truncate", "--yes"]);

    expect(ranScripts()).toEqual([
      "tailor-seed-idp-list--shop-idp",
      "tailor-seed-idp-truncate--shop-idp",
      "tailor-seed-idp-list--crm-idp",
      "tailor-seed-idp-truncate--crm-idp",
      "tailor-seed-idp-seed--shop-idp",
      "tailor-seed-idp-seed--crm-idp",
    ]);
  });
});
