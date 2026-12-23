import { EventEmitter } from "node:events";
import { watch } from "chokidar";
import { afterAll, beforeAll, expect, test, vi } from "vitest";
import { executeScriptReportingStart } from "#/cli/function/script-executor";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { bundleForRun } from "./bundle";
import { detectFunctionType } from "./detect";
import { startFunctionRunWatch } from "./watch";

vi.mock("chokidar", () => ({ watch: vi.fn() }));
vi.mock("#/cli/function/script-executor", () => ({ executeScriptReportingStart: vi.fn() }));
vi.mock("./detect", () => ({ detectFunctionType: vi.fn() }));
vi.mock("./bundle", () => ({ bundleForRun: vi.fn() }));

// change: a file changes; tick: the debounce elapses; edit: both; done: every pending bundle and
// execution finishes.
const STEPS = ["change", "tick", "edit", "done", "resume", "close"];
const orders = (n: number): string[][] =>
  n === 0 ? [[]] : orders(n - 1).flatMap((head) => STEPS.map((s) => [...head, s]));
const target = {
  filePath: "/p/fn.ts",
  config: { path: "/p/tailor.config.ts" },
  client: mockOperatorClient({}),
  workspaceId: "ws",
  authNamespace: "auth",
  machineUser: { name: "a", id: "m", attributes: null, attributeList: [] },
} as never;
let bundles = 0;
const bundled = () => ({
  bundledCode: "",
  scriptName: "s.js",
  sourceFiles: [`/p/dep${bundles++}.ts`],
});
const watcher = Object.assign(new EventEmitter(), { add: vi.fn(), close: vi.fn(async () => {}) });
const sideEffects = () =>
  [bundleForRun, executeScriptReportingStart, watcher.add].reduce(
    (sum, fn) => sum + vi.mocked(fn).mock.calls.length,
    0,
  );

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  vi.mocked(detectFunctionType).mockResolvedValue({ type: "plain", name: "fn" });
  vi.mocked(watch).mockImplementation(() => {
    setImmediate(() => watcher.emit("ready"));
    return watcher as never;
  });
});
afterAll(() => vi.useRealTimers());

async function play(steps: string[], startPaused: boolean) {
  watcher.removeAllListeners();
  const pending: (() => void)[] = [];
  let active = 0;
  let maxActive = 0;
  vi.mocked(bundleForRun)
    .mockReset()
    .mockResolvedValueOnce(bundled())
    .mockImplementation(() => new Promise((resolve) => pending.push(() => resolve(bundled()))));
  vi.mocked(executeScriptReportingStart)
    .mockReset()
    .mockImplementation(
      () =>
        new Promise((resolve) => {
          maxActive = Math.max(maxActive, ++active);
          pending.push(() => (active--, resolve({ success: true, logs: "", result: "{}" })));
        }),
    );
  const events: string[] = [];
  const handle = await startFunctionRunWatch({
    target,
    argFile: undefined,
    initialArg: undefined,
    signal: undefined,
    handleSignals: false,
    runOnStart: false,
    startPaused,
    onEvent: (event) => events.push(event.type),
  });
  let closed: object | undefined;
  let paused = startPaused;
  let scheduledWhilePaused = false;
  for (const step of steps) {
    if (step === "change" || step === "edit") watcher.emit("change", "/p/fn.ts");
    if (step === "tick" || step === "edit") await vi.advanceTimersByTimeAsync(100);
    for (let i = 0; step === "done" && i < 2; i++) {
      pending.splice(0).forEach((finish) => finish());
      await vi.advanceTimersByTimeAsync(0);
    }
    if (step === "resume") {
      paused = false;
      handle.resume();
    }
    if (step === "close") {
      await handle.close();
      closed ??= { events: events.length, sideEffects: sideEffects() };
    }
    await vi.advanceTimersByTimeAsync(0);
    scheduledWhilePaused ||=
      paused &&
      (vi.getTimerCount() > 0 || events.includes("scheduled") || events.includes("started"));
  }
  const end = { events: events.length, sideEffects: sideEffects() };
  await handle.close();
  return { events, maxActive, scheduledWhilePaused, end, closed: closed ?? end };
}

test("every order of 4 steps keeps the watch loop's promises", { timeout: 60_000 }, async () => {
  const violations: string[] = [];
  for (const startPaused of [false, true]) {
    for (const steps of orders(4)) {
      const { events, maxActive, scheduledWhilePaused, end, closed } = await play(
        steps,
        startPaused,
      );
      const check = (ok: boolean, promise: string) =>
        ok || violations.push(`${steps.join(",")} (startPaused=${startPaused}): ${promise}`);
      const started = events.includes("started");
      const ticks = steps.filter((s) => s === "tick" || s === "edit").length;
      const changed = steps.findIndex((s) => s === "change" || s === "edit");
      const [resume, close] = [steps.indexOf("resume"), steps.indexOf("close")];
      const held = startPaused && changed >= 0 && resume > changed && (close < 0 || close > resume);
      const ticked = steps.findIndex((s, i) => i > resume && (s === "tick" || s === "edit"));
      const count = (type: string) => events.filter((e) => e === type).length;
      const changes = steps.filter((s) => s === "change" || s === "edit").length;
      check(maxActive <= 1, "two runs at once");
      check(!scheduledWhilePaused, "scheduled a run while paused");
      check(events[0] === "ready", "ready is not first");
      check(JSON.stringify(end) === JSON.stringify(closed), "something happened after close");
      check(count("started") <= ticks, "more runs than debounces");
      check(count("scheduled") <= changes, "more scheduled than changes");
      check(count("finished") + count("failed") <= count("started"), "finished without started");
      check(!started || changed >= 0, "ran without any change");
      check(events.includes("scheduled") || !held, "change held while paused was dropped");
      check(
        started || !(held && ticked >= 0 && (close < 0 || ticked < close)),
        "held change never ran",
      );
    }
  }
  expect(violations.slice(0, 5)).toEqual([]);
});
