import { createCommonArgs, runCommand } from "@tailor-platform/sdk/cli";
import { startServer } from "@tailor-platform/shared/local-server";
import { openBrowser } from "@tailor-platform/shared/open-browser";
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

    await runCommand(functionUiCommand, ["--port", "0", "--open"], { globalArgs });

    expect(order).toEqual(["server", "function run"]);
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

    await runCommand(functionUiCommand, ["--port", "0"], { globalArgs });

    expect(vi.mocked(createFunctionRun).mock.calls[0]?.[0].getSelection()).toEqual({
      workspaceId: "11111111-1111-4111-8111-111111111111",
    });
  });

  test("keeps the scratch files in the directory of the config file and passes the function file as it was given", async () => {
    vi.stubEnv("TAILOR_CONFIG_PATH", "/work/app/tailor.config.ts");
    vi.mocked(startServer).mockRejectedValue(new Error("stop here"));

    await runCommand(functionUiCommand, ["add.ts", "--profile", "dev", "--port", "0"], {
      globalArgs,
    });

    const options = vi.mocked(createFunctionRun).mock.calls[0]?.[0];
    expect([options?.projectDir, options?.file]).toEqual(["/work/app", "add.ts"]);
  });

  test("tells the user to pass --profile when no workspace is selected, since this page has no workspace bar", async () => {
    vi.mocked(startServer).mockRejectedValue(new Error("stop here"));

    await runCommand(functionUiCommand, ["--port", "0"], { globalArgs });

    expect(vi.mocked(createFunctionRun).mock.calls[0]?.[0].noWorkspaceReason).toBe(
      "Pass --profile to choose the workspace the function runs in.",
    );
  });

  test("selects the profile it is given and nothing else, whatever TAILOR_PLATFORM_WORKSPACE_ID names", async () => {
    vi.stubEnv("TAILOR_PLATFORM_WORKSPACE_ID", "22222222-2222-4222-8222-222222222222");
    vi.mocked(startServer).mockRejectedValue(new Error("stop here"));

    await runCommand(functionUiCommand, ["--profile", "dev", "--port", "0"], { globalArgs });

    expect(vi.mocked(createFunctionRun).mock.calls[0]?.[0].getSelection()).toEqual({
      profile: "dev",
    });
  });
});
