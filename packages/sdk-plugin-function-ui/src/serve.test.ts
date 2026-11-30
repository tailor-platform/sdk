import { createCommonArgs, runCommand } from "@tailor-platform/sdk/cli";
import { startServer } from "@tailor-platform/shared/local-server";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { createFunctionRun } from "./function-run";
import { functionUiCommand } from "./serve";

vi.mock("./function-run", () => ({ createFunctionRun: vi.fn() }));
vi.mock("@tailor-platform/shared/local-server", () => ({ startServer: vi.fn() }));
vi.mock("@tailor-platform/shared/open-browser", () => ({ openBrowser: vi.fn() }));

const globalArgs = z.strictObject(createCommonArgs({ verboseAlias: "v" }));

describe("functionUiCommand", () => {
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

  test("selects the workspace of TAILOR_PLATFORM_WORKSPACE_ID when no profile is given", async () => {
    vi.stubEnv("TAILOR_PLATFORM_WORKSPACE_ID", "11111111-1111-4111-8111-111111111111");
    vi.mocked(startServer).mockRejectedValue(new Error("stop here"));

    try {
      await runCommand(functionUiCommand, ["--port", "0"], { globalArgs });
    } finally {
      vi.unstubAllEnvs();
    }

    expect(vi.mocked(createFunctionRun).mock.calls[0]?.[0].getSelection()).toEqual({
      workspaceId: "11111111-1111-4111-8111-111111111111",
    });
  });

  test("keeps the scratch files in the directory of the config file and resolves the function file from where the command was run", async () => {
    vi.stubEnv("TAILOR_CONFIG_PATH", "/work/app/tailor.config.ts");
    vi.mocked(startServer).mockRejectedValue(new Error("stop here"));

    try {
      await runCommand(functionUiCommand, ["add.ts", "--profile", "dev", "--port", "0"], {
        globalArgs,
      });
    } finally {
      vi.unstubAllEnvs();
    }

    const options = vi.mocked(createFunctionRun).mock.calls[0]?.[0];
    expect([options?.projectDir, options?.file]).toEqual([
      "/work/app",
      path.resolve(process.cwd(), "add.ts"),
    ]);
  });

  test("tells the user to pass --profile when no workspace is selected, since this page has no workspace bar", async () => {
    vi.mocked(startServer).mockRejectedValue(new Error("stop here"));

    await runCommand(functionUiCommand, ["--port", "0"], { globalArgs });

    expect(vi.mocked(createFunctionRun).mock.calls[0]?.[0].noWorkspaceReason).toBe(
      "Pass --profile to choose the workspace the function runs in.",
    );
  });

  test("selects the profile it is given and nothing else", async () => {
    vi.mocked(startServer).mockRejectedValue(new Error("stop here"));

    await runCommand(functionUiCommand, ["--profile", "dev", "--port", "0"], { globalArgs });

    expect(vi.mocked(createFunctionRun).mock.calls[0]?.[0].getSelection()).toEqual({
      profile: "dev",
    });
  });
});
