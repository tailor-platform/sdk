import { describe, expect, test, vi } from "vitest";
import { createRuns, type RunnerEvent, type RunnerInput, type StartRunner } from "./runs";
import type { RunRecord } from "./run-model";

function setup(selection: () => { profile?: string } = () => ({ profile: "dev" })) {
  const runners: { input: RunnerInput; emit: (event: RunnerEvent) => void; stop: () => void }[] =
    [];
  const startRunner: StartRunner = (input, emit) => {
    const stop = vi.fn();
    runners.push({ input, emit, stop });
    return { stop, exited: Promise.resolve() };
  };
  const saved: RunRecord[] = [];
  const selectionListeners: (() => void)[] = [];
  const runs = createRuns({
    history: { load: () => [], save: (run) => saved.push(run) },
    startRunner,
    getSelection: selection,
    onSelectionChange: (listener) => {
      selectionListeners.push(listener);
      return () => {};
    },
    noWorkspaceReason: "Select a profile.",
    now: () => "2026-01-01T00:00:00.000Z",
    createId: () => `run-${runners.length + 1}`,
  });
  const request = { workflow: "order", job: "main", file: "/p/order.ts", argText: '{"a":1}' };
  const change = () => selectionListeners.forEach((listener) => listener());
  return { runs, runners, saved, request, change };
}

describe("createRuns", () => {
  test("runs the job on the selected workspace with the parsed argument", () => {
    const { runs, runners, request } = setup();

    expect(runs.start(request)).toEqual({ ok: true, id: "run-1" });
    expect(runners[0]?.input).toEqual({
      file: "/p/order.ts",
      job: "main",
      arg: { a: 1 },
      profile: "dev",
    });
  });

  test("refuses an argument that is not an object or null, without running", () => {
    const { runs, runners, request } = setup();

    expect(runs.start({ ...request, argText: "[1]" })).toMatchObject({ ok: false });
    expect(runners).toHaveLength(0);
  });

  test("refuses to run while no workspace is selected", () => {
    const { runs, request } = setup(() => ({}));

    expect(runs.start(request)).toEqual({ ok: false, message: "Select a profile." });
  });

  test("saves and publishes each change the runner reports", () => {
    const { runs, runners, saved, request } = setup();
    const published: string[] = [];
    runs.subscribe((run) => published.push(run.status));
    runs.start(request);

    runners[0]?.emit({ type: "started", runId: "r", executionId: "x", workspaceId: "w" });

    expect(published).toEqual(["bundling", "running"]);
    expect(saved.at(-1)).toMatchObject({ id: "run-1", executionId: "x" });
    expect(runs.list()[0]?.status).toBe("running");
  });

  test("stops waiting for a run when told to", () => {
    const { runs, runners, request } = setup();
    runs.start(request);

    runs.stop("run-1");

    expect(runners[0]?.stop).toHaveBeenCalledOnce();
    expect(runs.list()[0]?.status).toBe("stopped");
  });

  test("stops waiting for every run when the selected workspace changes", () => {
    let profile = "dev";
    const { runs, runners, request, change } = setup(() => ({ profile }));
    runs.start(request);

    change();
    expect(runners[0]?.stop).toHaveBeenCalledTimes(0);

    profile = "prod";
    change();
    expect(runners[0]?.stop).toHaveBeenCalledOnce();
  });

  test("ends a run whose runner exits without saying how it went", () => {
    const { runs, runners, request } = setup();
    runs.start(request);

    runners[0]?.emit({ type: "exit" });

    expect(runs.list()[0]).toMatchObject({
      status: "error",
      error: expect.stringContaining("ended unexpectedly"),
    });
  });

  test("stops every run on close", async () => {
    const { runs, runners, request } = setup();
    runs.start(request);

    await runs.close();

    expect(runners[0]?.stop).toHaveBeenCalledOnce();
  });

  test("records the error when the runner cannot be started", () => {
    const runs = createRuns({
      history: { load: () => [], save: () => {} },
      startRunner: () => {
        throw new Error("EEXIST: build");
      },
      getSelection: () => ({ profile: "dev" }),
      onSelectionChange: () => () => {},
      noWorkspaceReason: "",
      createId: () => "run-1",
    });

    expect(runs.start({ workflow: "order", job: "main", file: "/f", argText: "" })).toEqual({
      ok: true,
      id: "run-1",
    });
    expect(runs.list()[0]).toMatchObject({ status: "error", error: "EEXIST: build" });
  });
});
