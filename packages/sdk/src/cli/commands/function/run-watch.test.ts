import { describe, expect, test, vi } from "vitest";
import { resolveFunctionRunTarget } from "#/cli/function/run";
import { startFunctionRunWatch } from "#/cli/function/watch";
import { captureStderr, captureStdoutStream } from "#/cli/test-helpers/capture-output";
import { tempCwd } from "#/cli/test-helpers/temp-cwd";
import { runFunctionWatch } from "./run-watch";
import type { FunctionRunTarget } from "#/cli/function/run-function";

vi.mock("#/cli/function/run", () => ({ resolveFunctionRunTarget: vi.fn() }));
vi.mock("#/cli/function/watch", () => ({ startFunctionRunWatch: vi.fn() }));

function handle() {
  return { closed: Promise.resolve(), resume: () => {}, close: async () => {} };
}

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
      configPath: `${tmp.dir}/tailor.config.ts`,
      profile: "dev",
      workspaceId: "ws-1",
    });

    expect([
      watch,
      vi.mocked(resolveFunctionRunTarget).mock.calls[0]![1],
      vi.mocked(startFunctionRunWatch).mock.calls[0]![0],
    ]).toEqual([
      handle,
      expect.objectContaining({
        file,
        config: `${tmp.dir}/tailor.config.ts`,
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

  test.each([
    {
      name: "the type definitions the schema snapshot check generated",
      event: {
        type: "typeDefinitionsGenerated",
        typeDefinitions: { written: true, path: "/proj/tailor.d.ts" },
      },
      result: { typeDefinitions: { written: true, path: "/proj/tailor.d.ts" } },
    },
    {
      name: "a skipped schema snapshot check",
      event: { type: "schemaSnapshotCheckSkipped" },
      result: { schemaSnapshotCheckSkipped: true },
    },
  ] as const)("returns $name, printing nothing", async ({ event, result }) => {
    using tmp = tempCwd("run-watch-result-");
    vi.mocked(resolveFunctionRunTarget).mockImplementation(async (_deps, _options, hooks) => {
      hooks?.report?.({ type: "schemaSnapshotCheckStarted" });
      hooks?.report?.(event);
      return { workspaceId: "ws-1" } as FunctionRunTarget;
    });
    const watchHandle = handle();
    vi.mocked(startFunctionRunWatch).mockResolvedValue(watchHandle);
    using stdout = captureStdoutStream();
    using stderr = captureStderr();

    const watch = await runFunctionWatch({
      file: `${tmp.dir}/fn.ts`,
      argFile: `${tmp.dir}/arg.json`,
      onEvent: () => {},
    });

    expect(watch).toEqual({ ...watchHandle, ...result });
    expect(stdout.output).toBe("");
    expect(stderr.output).toBe("");
  });

  test("hands allowSchemaDrift to the target resolution, and startPaused and the signal to the watch", async () => {
    using tmp = tempCwd("run-watch-paused-");
    const file = `${tmp.dir}/fn.ts`;
    vi.mocked(resolveFunctionRunTarget).mockClear();
    vi.mocked(resolveFunctionRunTarget).mockResolvedValue({ workspaceId: "ws-1" } as never);
    vi.mocked(startFunctionRunWatch).mockClear();
    vi.mocked(startFunctionRunWatch).mockResolvedValue(handle());
    const { signal } = new AbortController();

    await runFunctionWatch({
      file,
      argFile: `${tmp.dir}/arg.json`,
      onEvent: () => {},
      allowSchemaDrift: true,
      startPaused: true,
      signal,
    });

    expect(vi.mocked(resolveFunctionRunTarget).mock.calls[0]![1]).toMatchObject({
      allowSchemaDrift: true,
    });
    expect(vi.mocked(startFunctionRunWatch).mock.calls[0]![0]).toMatchObject({
      startPaused: true,
      signal,
    });
  });

  test.each([
    { when: "before the call", resolves: 0 },
    { when: "while the target resolves", resolves: 1 },
  ] as const)(
    "rejects with the signal's reason without starting the watch when it aborts $when",
    async ({ when, resolves }) => {
      using tmp = tempCwd("run-watch-aborted-");
      const controller = new AbortController();
      const reason = new Error("stopped");
      if (when === "before the call") controller.abort(reason);
      vi.mocked(resolveFunctionRunTarget).mockImplementation(async () => {
        if (when === "while the target resolves") controller.abort(reason);
        return { workspaceId: "ws-1" } as never;
      });
      vi.mocked(resolveFunctionRunTarget).mockClear();
      vi.mocked(startFunctionRunWatch).mockClear();

      const watch = runFunctionWatch({
        file: `${tmp.dir}/fn.ts`,
        argFile: `${tmp.dir}/arg.json`,
        onEvent: () => {},
        signal: controller.signal,
      });

      await expect(watch).rejects.toBe(reason);
      expect(resolveFunctionRunTarget).toHaveBeenCalledTimes(resolves);
      expect(startFunctionRunWatch).not.toHaveBeenCalled();
    },
  );
});
