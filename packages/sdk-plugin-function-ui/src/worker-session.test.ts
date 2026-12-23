import { logger } from "@tailor-platform/sdk/cli";
import * as path from "pathe";
import { describe, expect, test, vi } from "vitest";
import { serveWatchCommands } from "./worker-session";
import type { WatchWorkerCommand, WatchWorkerInput } from "./watch-worker";
import type { FunctionRunWatch, RunFunctionWatchOptions } from "@tailor-platform/sdk/cli";

const input: WatchWorkerInput = { file: "/p/f.ts", argFile: "/tmp/a.json" };

type SetupOverrides = {
  close?: () => Promise<void>;
  settle?: () => Promise<void>;
  typeDefinitions?: FunctionRunWatch["typeDefinitions"];
};

function setup(overrides: SetupOverrides = {}) {
  const handlers: ((command: WatchWorkerCommand) => void)[] = [];
  const port = {
    on: (_event: "message", handler: (command: WatchWorkerCommand) => void) => {
      handlers.push(handler);
    },
    postMessage: vi.fn(),
  };
  const watch = {
    resume: vi.fn(),
    close: vi.fn(overrides.close ?? (async () => {})),
    typeDefinitions: overrides.typeDefinitions,
  };
  const settle = vi.fn(overrides.settle ?? (async () => {}));
  const exit = vi.fn();
  const runWatch = vi.fn(async (_options: RunFunctionWatchOptions) => watch);
  const send = (command: WatchWorkerCommand) => handlers.forEach((handler) => handler(command));
  return {
    port,
    watch,
    settle,
    exit,
    runWatch,
    send,
    serve: () => serveWatchCommands({ port, input, runWatch, settle, exit }),
  };
}

function setupSlowStart() {
  const base = setup();
  let finish: () => void = () => {};
  const runWatch = vi.fn(async (_options: RunFunctionWatchOptions) => {
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return base.watch;
  });
  return {
    ...base,
    finishStart: () => finish(),
    serve: () =>
      serveWatchCommands({
        port: base.port,
        input,
        runWatch,
        settle: base.settle,
        exit: base.exit,
      }),
  };
}

describe("serveWatchCommands", () => {
  test("hands the watch the events it reports through the port and the input it was given", async () => {
    const { serve, runWatch, port } = setup();

    await serve();

    const options = runWatch.mock.calls[0]![0];
    options.onEvent({ type: "ready", argFile: "/tmp/a.json" });
    expect([options.file, port.postMessage.mock.calls]).toEqual([
      "/p/f.ts",
      [[{ type: "ready", argFile: "/tmp/a.json" }]],
    ]);
  });

  test("prints the type definitions the watch generated, as the watch printed them before", async () => {
    using success = vi.spyOn(logger, "success").mockImplementation(() => {});
    using _newline = vi.spyOn(logger, "newline").mockImplementation(() => {});
    const { serve } = setup({
      typeDefinitions: { written: true, path: path.resolve("tailor.d.ts") },
    });

    await serve();

    expect(success).toHaveBeenCalledExactlyOnceWith("Generated type definitions: tailor.d.ts", {
      mode: "plain",
    });
  });

  test("resumes the watch when told to activate", async () => {
    const { serve, send, watch } = setup();
    await serve();

    send({ type: "activate" });

    expect(watch.resume).toHaveBeenCalledTimes(1);
  });

  test("waits for a login refresh that is still storing its token before it exits on stop", async () => {
    let finishRefresh: () => void = () => {};
    const { serve, send, exit, settle, watch } = setup({
      settle: () =>
        new Promise<void>((resolve) => {
          finishRefresh = resolve;
        }),
    });
    await serve();

    send({ type: "stop" });
    await vi.waitFor(() => expect(settle.mock.calls.length).toBe(1));
    const exitedBeforeRefreshEnded = exit.mock.calls.length;
    finishRefresh();
    await vi.waitFor(() => expect(exit.mock.calls.length).toBe(1));

    expect([watch.close.mock.calls.length, exitedBeforeRefreshEnded, exit.mock.calls]).toEqual([
      1,
      0,
      [[0]],
    ]);
  });

  test("tells the starting thread it is waiting for a login refresh before it waits, so that thread does not end it meanwhile", async () => {
    const { serve, send, port, settle } = setup({ settle: () => new Promise<void>(() => {}) });
    await serve();

    send({ type: "stop" });
    await vi.waitFor(() => expect(settle.mock.calls.length).toBe(1));

    expect(port.postMessage.mock.calls).toEqual([[{ type: "settling" }]]);
  });

  test("settles and exits on a stop without waiting for a start that does not finish", async () => {
    const { send, port, settle, exit, watch } = setup();
    const hanging = vi.fn(() => new Promise<never>(() => {}));
    void serveWatchCommands({
      port,
      input,
      runWatch: hanging,
      settle,
      exit,
    });

    send({ type: "stop" });
    await vi.waitFor(() => expect(exit.mock.calls.length).toBe(1));

    expect([
      port.postMessage.mock.calls,
      settle.mock.calls.length,
      watch.close.mock.calls.length,
      exit.mock.calls,
    ]).toEqual([[[{ type: "settling" }]], 1, 0, [[0]]]);
  });

  test("closes a watch that finishes starting after the stop", async () => {
    const { serve, send, watch, settle, exit, finishStart } = setupSlowStart();

    const serving = serve();
    send({ type: "stop" });
    await vi.waitFor(() => expect(exit.mock.calls.length).toBe(1));
    finishStart();
    await serving;

    expect([watch.close.mock.calls.length, settle.mock.calls.length, exit.mock.calls]).toEqual([
      1,
      1,
      [[0]],
    ]);
  });

  test("resumes the watch once it is up when it was told to activate while it was still starting", async () => {
    const { serve, send, watch, finishStart } = setupSlowStart();

    const serving = serve();
    send({ type: "activate" });
    finishStart();
    await serving;

    expect(watch.resume).toHaveBeenCalledTimes(1);
  });

  test("reports why the watch could not start and exits with 1", async () => {
    const { port, exit, settle } = setup();
    const failing = vi.fn(async () => {
      throw new Error("no workspace");
    });

    await serveWatchCommands({ port, input, runWatch: failing, settle, exit });

    expect([port.postMessage.mock.calls, exit.mock.calls]).toEqual([
      [[{ type: "start-failed", message: "no workspace" }]],
      [[1]],
    ]);
  });
});
