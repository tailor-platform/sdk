import { describe, expect, test, vi } from "vitest";
import { resolveFunctionRunTarget } from "#/cli/function/run";
import { startFunctionRunWatch } from "#/cli/function/watch";
import { tempCwd } from "#/cli/shared/test-helpers/temp-cwd";
import { runFunctionWatch } from "./run-watch";
import type { FunctionRunTarget } from "#/cli/function/run-function";

vi.mock("#/cli/function/run", () => ({ resolveFunctionRunTarget: vi.fn() }));
vi.mock("#/cli/function/watch", () => ({ startFunctionRunWatch: vi.fn() }));

describe("runFunctionWatch", () => {
  test("watches the target selected by the options, reporting to onEvent without handling signals", async () => {
    using tmp = tempCwd("run-watch-");
    const file = `${tmp.dir}/fn.ts`;
    const target = { workspaceId: "ws-1" } as FunctionRunTarget;
    const handle = { closed: Promise.resolve(), resume: () => {}, close: async () => {} };
    vi.mocked(resolveFunctionRunTarget).mockResolvedValue(target);
    vi.mocked(startFunctionRunWatch).mockResolvedValue(handle);
    const onEvent = vi.fn();

    const watch = await runFunctionWatch({
      file,
      argFile: `${tmp.dir}/arg.json`,
      onEvent,
      profile: "dev",
      workspaceId: "ws-1",
    });

    expect([
      watch,
      vi.mocked(resolveFunctionRunTarget).mock.calls[0]![0],
      vi.mocked(startFunctionRunWatch).mock.calls[0]![0],
    ]).toEqual([
      handle,
      expect.objectContaining({
        file,
        profile: "dev",
        workspaceId: "ws-1",
        allowSchemaDrift: false,
      }),
      {
        target,
        argFile: `${tmp.dir}/arg.json`,
        initialArg: undefined,
        onEvent,
        handleSignals: false,
      },
    ]);
  });

  test("hands startPaused to the watch", async () => {
    using tmp = tempCwd("run-watch-paused-");
    const file = `${tmp.dir}/fn.ts`;
    vi.mocked(resolveFunctionRunTarget).mockResolvedValue({ workspaceId: "ws-1" } as never);
    vi.mocked(startFunctionRunWatch).mockClear();
    vi.mocked(startFunctionRunWatch).mockResolvedValue({
      closed: Promise.resolve(),
      resume: () => {},
      close: async () => {},
    });

    await runFunctionWatch({
      file,
      argFile: `${tmp.dir}/arg.json`,
      onEvent: () => {},
      startPaused: true,
    });

    expect(vi.mocked(startFunctionRunWatch).mock.calls[0]![0]).toMatchObject({ startPaused: true });
  });
});
