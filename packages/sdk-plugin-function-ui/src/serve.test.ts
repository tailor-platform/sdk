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

  test("does not accept --workspace-id, so the profile alone picks the workspace", async () => {
    const result = await runCommand(
      functionUiCommand,
      ["--profile", "dev", "--workspace-id", "11111111-1111-4111-8111-111111111111"],
      { globalArgs },
    );

    expect([result.exitCode === 0, vi.mocked(createFunctionRun).mock.calls.length]).toEqual([
      false,
      0,
    ]);
  });

  test("selects the profile it is given and nothing else", async () => {
    vi.mocked(startServer).mockRejectedValue(new Error("stop here"));

    await runCommand(functionUiCommand, ["--profile", "dev", "--port", "0"], { globalArgs });

    expect(vi.mocked(createFunctionRun).mock.calls[0]?.[0].getSelection()).toEqual({
      profile: "dev",
    });
  });
});
