import { createCommonArgs, runCommand } from "@tailor-platform/sdk/cli";
import { startServer } from "@tailor-platform/shared/local-server";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { createFunctionRun } from "./function-run";
import { functionUiCommand } from "./serve";

vi.mock("./function-run", () => ({ createFunctionRun: vi.fn() }));
vi.mock("@tailor-platform/shared/local-server", () => ({ startServer: vi.fn() }));
vi.mock("./open-browser", () => ({ openBrowser: vi.fn() }));

const globalArgs = z.strictObject(createCommonArgs({ verboseAlias: "v" }));

describe("functionUiCommand", () => {
  const close = vi.fn();

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(createFunctionRun).mockResolvedValue({
      handler: Object.assign(() => new Response(), { close: () => {} }),
      paths: { file: "f.ts", argFile: "a.json5", resultFile: "r.json" },
      close,
    } as never);
  });

  test("closes the function run when the server cannot start", async () => {
    vi.mocked(startServer).mockRejectedValue(new Error("listen EACCES"));

    const result = await runCommand(functionUiCommand, ["--port", "0"], { globalArgs });

    expect([result.exitCode === 0, close.mock.calls.length]).toEqual([false, 1]);
  });
});
