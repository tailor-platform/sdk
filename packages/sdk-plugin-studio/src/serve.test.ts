import { createFunctionRun } from "@tailor-platform/sdk-plugin-function-ui";
import { createCommonArgs, runCommand } from "@tailor-platform/sdk/cli";
import { startServer } from "@tailor-platform/shared/local-server";
import { openBrowser } from "@tailor-platform/shared/open-browser";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { discoverTab } from "./discover-tab";
import { uiCommand } from "./serve";

vi.mock("@tailor-platform/sdk-plugin-function-ui", () => ({ createFunctionRun: vi.fn() }));
vi.mock("@tailor-platform/shared/local-server", () => ({ startServer: vi.fn() }));
vi.mock("./discover-tab", () => ({ discoverTab: vi.fn() }));
vi.mock("@tailor-platform/shared/open-browser", () => ({ openBrowser: vi.fn() }));
vi.mock("./selection-store", () => ({
  createSelectionStore: () => ({ load: () => undefined, save: () => {} }),
}));
vi.mock("./workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./workspace-context")>()),
  listProfiles: async () => [],
}));

const globalArgs = z.strictObject(createCommonArgs({ verboseAlias: "v" }));

describe("uiCommand", () => {
  const close = vi.fn();

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  beforeEach(() => {
    vi.resetAllMocks();
    for (const name of [
      "TAILOR_PLATFORM_PROFILE",
      "TAILOR_PLATFORM_WORKSPACE_ID",
      "TAILOR_CONFIG_PATH",
    ]) {
      vi.stubEnv(name, "");
    }
    vi.mocked(createFunctionRun).mockResolvedValue({
      handler: Object.assign(() => new Response(), { close: () => {} }),
      paths: { file: "f.ts", argFile: "a.json5", resultFile: "r.json" },
      close,
    } as never);
    vi.mocked(discoverTab).mockResolvedValue({
      id: "tailordb-erd",
      title: "ERD",
      state: "missing",
    } as never);
  });

  test("closes the function run when the server cannot start", async () => {
    vi.mocked(startServer).mockRejectedValue(new Error("listen EACCES"));

    const result = await runCommand(uiCommand, ["--port", "0"], { globalArgs });

    expect([result.exitCode === 0, close.mock.calls.length]).toEqual([false, 1]);
  });

  test("closes the server before waiting for the function run, so no request starts a watch the shutdown does not wait for", async () => {
    const order: string[] = [];
    vi.mocked(startServer).mockResolvedValue({
      port: 1,
      url: "http://127.0.0.1:1/",
      close: async () => {
        order.push("server");
      },
    });
    close.mockImplementation(async () => {
      order.push("function run");
    });
    vi.mocked(openBrowser).mockRejectedValue(new Error("no browser"));

    await runCommand(uiCommand, ["--port", "0", "--open"], { globalArgs });

    expect(order).toEqual(["server", "function run"]);
  });

  test("closes plugin handlers when starting the server fails", async () => {
    const closePlugin = vi.fn();
    vi.mocked(discoverTab).mockResolvedValueOnce({
      id: "seed",
      title: "Seed",
      state: "mounted",
      handler: Object.assign(() => new Response(), { close: closePlugin }),
    });
    vi.mocked(startServer).mockRejectedValue(new Error("listen EACCES"));

    await runCommand(uiCommand, ["--port", "0"], { globalArgs });

    expect(closePlugin).toHaveBeenCalledOnce();
  });

  test("closes plugins already discovered when a later discovery fails", async () => {
    const closePlugin = vi.fn();
    vi.mocked(discoverTab)
      .mockResolvedValueOnce({
        id: "seed",
        title: "Seed",
        state: "mounted",
        handler: Object.assign(() => new Response(), { close: closePlugin }),
      })
      .mockRejectedValueOnce(new Error("Cannot load UI"));

    await runCommand(uiCommand, ["--port", "0"], { globalArgs });

    expect(closePlugin).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  test("closes the remaining plugins and the function run when one plugin fails to close", async () => {
    const closeSecond = vi.fn();
    vi.mocked(discoverTab)
      .mockResolvedValueOnce({
        id: "seed",
        title: "Seed",
        state: "mounted",
        handler: Object.assign(() => new Response(), {
          close: () => Promise.reject(new Error("watcher stuck")),
        }),
      })
      .mockResolvedValueOnce({
        id: "erd",
        title: "ERD",
        state: "mounted",
        handler: Object.assign(() => new Response(), { close: closeSecond }),
      });
    vi.mocked(startServer).mockRejectedValue(new Error("listen EACCES"));

    await runCommand(uiCommand, ["--port", "0"], { globalArgs });

    expect([closeSecond.mock.calls.length, close.mock.calls.length]).toEqual([1, 1]);
  });

  test("passes --function-file as it was given, for the function run to take from where the command was run", async () => {
    vi.mocked(startServer).mockRejectedValue(new Error("stop here"));

    await runCommand(uiCommand, ["--port", "0", "--function-file", "add.ts"], { globalArgs });

    expect(vi.mocked(createFunctionRun).mock.calls[0]?.[0].file).toBe("add.ts");
  });
});
