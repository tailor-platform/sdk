import { EventEmitter } from "node:events";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createCommonArgs, runCommand } from "@tailor-platform/sdk/cli";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import open from "open";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { seedStudioCommand } from "./studio";

vi.mock("open", () => ({ default: vi.fn() }));

const sdk = vi.hoisted(() => ({ loadSeedContext: vi.fn(), printTypeDefinitions: vi.fn() }));
const lines = vi.hoisted(() => ({ startStudioServer: vi.fn() }));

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

vi.mock("@lines-db/studio", () => lines);

let distPath: string;
let dataDir: string;
let cogs: string;
let startStudioServer: typeof lines.startStudioServer;
let closeStudio: ReturnType<typeof vi.fn<() => Promise<void>>>;
let exit: ReturnType<typeof vi.spyOn>;
let stop: AbortController;

function writeRows(file: string, rows: object[]): void {
  writeFileSync(file, rows.map((row) => `${JSON.stringify(row)}\n`).join(""));
}

beforeEach(() => {
  vi.resetAllMocks();
  stop = new AbortController();
  exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
  vi.stubEnv("TAILOR_CONFIG_PATH", undefined);
  distPath = tempDirForTest("seed-studio-command-");
  dataDir = path.join(distPath, "data");
  cogs = path.join(dataDir, "cogs");
  mkdirSync(cogs, { recursive: true });
  writeRows(path.join(dataDir, "Item.jsonl"), [{ id: "i1" }]);
  writeRows(path.join(cogs, "Item.jsonl"), []);
  sdk.loadSeedContext.mockResolvedValue({
    config: { path: path.join(distPath, "tailor.config.ts") },
    distPath,
    datasets: {},
    idpUser: null,
    namespaces: [
      {
        namespace: "tailordb",
        types: ["Item"],
        dependencies: { Item: [] },
        selfRefTypes: [],
        requiredFields: { Item: [] },
      },
    ],
  });
  closeStudio = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  startStudioServer = lines.startStudioServer;
  startStudioServer.mockImplementation(async () => {
    setTimeout(() => stop.abort(), 1);
    return { url: "http://127.0.0.1:4848", token: "token", close: closeStudio };
  });
});

afterEach(() => {
  exit.mockRestore();
  vi.unstubAllEnvs();
});

function runStudio(args: string[]) {
  const stoppable = {
    ...seedStudioCommand,
    run: (commandArgs: never) =>
      seedStudioCommand.run?.(Object.assign({}, commandArgs, { $signal: stop.signal })),
  } as typeof seedStudioCommand;
  return runCommand(stoppable, args, {
    globalArgs: z.strictObject(createCommonArgs({ verboseAlias: "v" })),
  });
}

describe("seedStudioCommand", () => {
  test("opens the seed data directory under the seedPlugin distPath", async () => {
    const result = await runStudio([]);

    expect(result.exitCode).toBe(0);
    expect(startStudioServer).toHaveBeenCalledWith(
      expect.objectContaining({ dataDir, port: 4848, writeFilledValues: "primaryKey" }),
    );
  });

  test("prints the type definitions loading the seed context generated", async () => {
    sdk.loadSeedContext.mockResolvedValue({
      ...(await sdk.loadSeedContext()),
      typeDefinitions: { written: true, path: path.resolve("tailor.d.ts") },
    });

    expect((await runStudio([])).exitCode).toBe(0);

    expect(sdk.printTypeDefinitions).toHaveBeenCalledWith({
      written: true,
      path: path.resolve("tailor.d.ts"),
    });
  });

  test("loads a seed context that accepts tables several namespaces define", async () => {
    expect((await runStudio([])).exitCode).toBe(0);

    expect(sdk.loadSeedContext).toHaveBeenCalledWith(
      expect.objectContaining({ allowSharedTableNames: true }),
    );
  });

  test("opens the given data directory instead", async () => {
    const result = await runStudio([cogs]);

    expect(result.exitCode).toBe(0);
    expect(startStudioServer).toHaveBeenCalledWith(expect.objectContaining({ dataDir: cogs }));
    expect(sdk.loadSeedContext).not.toHaveBeenCalled();
  });

  test("checks a dataset opened by path against the schema files of the directory above it", async () => {
    writeFileSync(path.join(dataDir, "Item.schema.ts"), "export const schema = {};\n");

    const result = await runStudio([cogs]);

    expect(result.exitCode).toBe(0);
    expect(startStudioServer).toHaveBeenCalledWith(
      expect.objectContaining({ dataDir: cogs, schemaDir: dataDir }),
    );
  });

  test.each([".schema.mts", ".schema.cts"])(
    "recognizes %s as the schema files of the directory above a dataset opened by path",
    async (extension) => {
      writeFileSync(path.join(dataDir, `Item${extension}`), "export const schema = {};\n");

      await runStudio([cogs]);

      expect(startStudioServer).toHaveBeenCalledWith(
        expect.objectContaining({ dataDir: cogs, schemaDir: dataDir }),
      );
    },
  );

  test.each([".schema.ts", ".schema.mts"])(
    "keeps a dataset's own %s files instead of taking the schemas above it",
    async (extension) => {
      writeFileSync(path.join(dataDir, "Item.schema.ts"), "export const schema = {};\n");
      writeFileSync(path.join(cogs, `Item${extension}`), "export const schema = {};\n");

      await runStudio([cogs]);

      expect(startStudioServer).toHaveBeenCalledWith(
        expect.not.objectContaining({ schemaDir: expect.anything() }),
      );
    },
  );

  test("opens the selected datasets together with the base seed data, sharing its schema files", async () => {
    const result = await runStudio(["--dataset", "cogs"]);

    expect(result.exitCode).toBe(0);
    expect(startStudioServer).toHaveBeenCalledWith(
      expect.objectContaining({ dataDir: [dataDir, cogs], schemaDir: dataDir }),
    );
  });

  test("opens only the selected datasets with --no-base", async () => {
    const result = await runStudio(["--dataset", "cogs", "--no-base"]);

    expect(result.exitCode).toBe(0);
    expect(startStudioServer).toHaveBeenCalledWith(
      expect.objectContaining({ dataDir: cogs, schemaDir: dataDir }),
    );
  });

  describe("with defaults.noBase in the seedPlugin options", () => {
    beforeEach(async () => {
      sdk.loadSeedContext.mockResolvedValue({
        ...(await sdk.loadSeedContext()),
        defaults: { noBase: true },
      });
    });

    test("opens only the selected datasets", async () => {
      const result = await runStudio(["--dataset", "cogs"]);

      expect(result.exitCode).toBe(0);
      expect(startStudioServer).toHaveBeenCalledWith(
        expect.objectContaining({ dataDir: cogs, schemaDir: dataDir }),
      );
    });

    test("opens the base data too with --no-base=false", async () => {
      const result = await runStudio(["--dataset", "cogs", "--no-base=false"]);

      expect(result.exitCode).toBe(0);
      expect(startStudioServer).toHaveBeenCalledWith(
        expect.objectContaining({ dataDir: [dataDir, cogs] }),
      );
    });

    test("rejects a run without a dataset", async () => {
      const result = await runStudio([]);

      expect(result.exitCode).toBe(1);
      expect(String(result.error)).toContain("--no-base needs at least one --dataset");
    });
  });

  test("does not take -p for the port, which the host CLI reads as --profile", async () => {
    const result = await runStudio(["-p", "0"]);

    expect(result.exitCode).not.toBe(0);
    expect(startStudioServer).not.toHaveBeenCalled();
  });

  test("passes --port through", async () => {
    const result = await runStudio(["--port", "0"]);

    expect(result.exitCode).toBe(0);
    expect(startStudioServer).toHaveBeenCalledWith(expect.objectContaining({ port: 0 }));
  });

  test("tells where the studio runs and stops it when the command is stopped", async () => {
    await runStudio([]);

    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining("http://127.0.0.1:4848"));
    expect(closeStudio).toHaveBeenCalledTimes(1);
  });

  test("ends the command normally once the studio is closed on a stop signal", async () => {
    const result = await runStudio([]);

    expect(closeStudio).toHaveBeenCalledWith();
    expect(result.exitCode).toBe(0);
    expect(exit).not.toHaveBeenCalled();
  });

  test("does not open a browser unless asked", async () => {
    await runStudio([]);

    expect(open).not.toHaveBeenCalled();
  });

  test("opens the studio in the browser with --open", async () => {
    const result = await runStudio(["--open"]);

    expect(result.exitCode).toBe(0);
    expect(open).toHaveBeenCalledWith("http://127.0.0.1:4848");
  });

  test("keeps serving and tells the address when the browser cannot be opened", async () => {
    vi.mocked(open).mockResolvedValue(Object.assign(new EventEmitter(), { exitCode: 1 }) as never);

    const result = await runStudio(["--open"]);

    expect(result.exitCode).toBe(0);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.stringContaining("open the URL above manually"),
    );
  });

  test("prints the address and the data directory as JSON with --json", async () => {
    await runStudio(["--json"]);

    expect(logger.out).toHaveBeenCalledWith({ url: "http://127.0.0.1:4848", dataDir });
  });

  test("tells to pass --port when the port is already in use", async () => {
    startStudioServer.mockRejectedValue(
      Object.assign(new Error("listen EADDRINUSE: address already in use 127.0.0.1:4848"), {
        code: "EADDRINUSE",
      }),
    );

    const result = await runStudio([]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("Port 4848 is already in use");
    expect(String(result.error)).toContain("--port");
  });

  test("rejects a path combined with --dataset", async () => {
    const result = await runStudio([cogs, "--dataset", "cogs"]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("cannot be combined with a path");
    expect(startStudioServer).not.toHaveBeenCalled();
  });

  test("rejects --no-base without a dataset", async () => {
    const result = await runStudio(["--no-base"]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("--no-base needs at least one --dataset");
    expect(startStudioServer).not.toHaveBeenCalled();
  });

  test("does not tell to generate when the path given is missing", async () => {
    const result = await runStudio([path.join(distPath, "dta")]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("Seed data directory not found");
    expect(String(result.error)).not.toContain("tailor generate");
    expect(startStudioServer).not.toHaveBeenCalled();
  });

  test("names the file to add when a dataset opened without the base data references a table only the base data holds", async () => {
    startStudioServer.mockRejectedValue(
      new Error("Foreign key reference to non-existent table 'Customer' in table 'SalesOrder'"),
    );

    const result = await runStudio(["--dataset", "cogs", "--no-base"]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("SalesOrder has a foreign key to Customer");
    expect(String(result.error)).toContain("Customer.jsonl");
    expect(String(result.error)).toContain("on top of the base seed data");
  });

  test("names the file to add when a dataset opened by path references a table only the base data holds", async () => {
    writeFileSync(path.join(dataDir, "Item.schema.ts"), "export const schema = {};\n");
    startStudioServer.mockRejectedValue(
      new Error("Foreign key reference to non-existent table 'Customer' in table 'SalesOrder'"),
    );

    const result = await runStudio([cogs]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("SalesOrder has a foreign key to Customer");
  });

  test("leaves a missing referenced table as it is when the base data is opened too", async () => {
    startStudioServer.mockRejectedValue(
      new Error("Foreign key reference to non-existent table 'Customer' in table 'SalesOrder'"),
    );

    const result = await runStudio(["--dataset", "cogs"]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toBe(
      "Error: Foreign key reference to non-existent table 'Customer' in table 'SalesOrder'",
    );
  });

  test("tells to generate first when the seed data directory is missing", async () => {
    rmSync(dataDir, { recursive: true, force: true });

    const result = await runStudio([]);

    expect(result.exitCode).toBe(1);
    expect(String(result.error)).toContain("Seed data directory not found");
    expect(String(result.error)).toContain("`tailor generate` to create it");
    expect(startStudioServer).not.toHaveBeenCalled();
  });
});
