import { createFunctionRun } from "@tailor-platform/sdk-plugin-function-ui";
import { createCommonArgs, runCommand } from "@tailor-platform/sdk/cli";
import { startServer } from "@tailor-platform/shared/local-server";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { discoverTab } from "./discover-tab";
import { uiCommand } from "./serve";

vi.mock("@tailor-platform/sdk-plugin-function-ui", () => ({ createFunctionRun: vi.fn() }));
vi.mock("@tailor-platform/shared/local-server", () => ({ startServer: vi.fn() }));
vi.mock("./discover-tab", () => ({ discoverTab: vi.fn() }));
vi.mock("./open-browser", () => ({ openBrowser: vi.fn() }));
vi.mock("./selection-store", () => ({
  createSelectionStore: () => ({ load: () => undefined, save: () => {} }),
  projectDirectory: () => process.cwd(),
}));
vi.mock("./workspace-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./workspace-context")>()),
  listProfiles: async () => [],
}));

const globalArgs = z.strictObject(createCommonArgs({ verboseAlias: "v" }));

describe("uiCommand", () => {
  const close = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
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
});
