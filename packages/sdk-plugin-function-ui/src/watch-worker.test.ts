import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { aroundAll, describe, expect, test } from "vitest";
import { startWatchWorker } from "./watch-worker";
import type { RunEvent, RunInput } from "./run-types";

let dir: string;
let buildRoot: string;

aroundAll(async (runSuite) => {
  using tmp = tempDir("studio-worker-");
  dir = tmp.dir;
  buildRoot = path.join(dir, "build");
  await runSuite();
});

const input: RunInput = {
  file: "/p/function.ts",
  argFile: "/tmp/arg.json",
  workspace: { profile: "dev", workspaceId: "ws-1" },
  env: { PATH: process.env.PATH, KEPT: "yes" },
};

function workerFile(name: string, code: string): string {
  const file = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(file, code);
  return file;
}

async function collect(events: AsyncIterable<RunEvent>): Promise<RunEvent[]> {
  const all: RunEvent[] = [];
  for await (const event of events) all.push(event);
  return all;
}

describe("startWatchWorker", () => {
  test("turns what the watch reports into run events, then the exit code", async () => {
    const file = workerFile(
      "reports",
      `import { parentPort } from "node:worker_threads";
for (const message of [
  { type: "ready", argFile: "/tmp/arg.json" },
  { type: "scheduled" },
  { type: "queued" },
  { type: "started" },
  { type: "warning", warning: { type: "startedJobsNotRun", message: "only the body", context: {} } },
  { type: "watcherFailed", error: { error: { message: "EMFILE" } } },
  { type: "finished", record: { success: true, result: "3", executionId: "e1" } },
  { type: "failed", error: { error: { message: "boom", suggestion: "Retry." } } },
  { type: "start-failed", message: "no workspace" },
]) parentPort.postMessage(message);`,
    );

    const events = await collect(startWatchWorker(input, { workerFile: file, buildRoot }).events);

    expect(events).toEqual([
      { type: "ready" },
      { type: "scheduled" },
      { type: "queued" },
      { type: "started" },
      { type: "finished", record: { success: true, result: "3", executionId: "e1" } },
      { type: "failed", text: "boom\nRetry." },
      { type: "failed", text: "no workspace" },
      { type: "exit", code: 0 },
    ]);
  });

  test("hands the worker the function, the argument file and the workspace, and its own environment", async () => {
    const file = workerFile(
      "input",
      `import { workerData } from "node:worker_threads";
console.log(JSON.stringify({ workerData, kept: process.env.KEPT, home: process.env.HOME ?? null }));`,
    );

    const events = await collect(startWatchWorker(input, { workerFile: file, buildRoot }).events);

    const note = events.find((event) => event.type === "note");
    expect(JSON.parse(note && "text" in note ? note.text : "null")).toEqual({
      workerData: {
        file: "/p/function.ts",
        argFile: "/tmp/arg.json",
        profile: "dev",
        workspaceId: "ws-1",
        runOnStart: true,
      },
      kept: "yes",
      home: null,
    });
  });

  test("shows each line the worker prints, on stdout or stderr, as a note", async () => {
    const file = workerFile(
      "lines",
      `console.log("one\\ntwo");
console.error("warn");`,
    );

    const events = await collect(startWatchWorker(input, { workerFile: file, buildRoot }).events);

    expect(events).toEqual(
      expect.arrayContaining([
        { type: "note", text: "one" },
        { type: "note", text: "two" },
        { type: "note", text: "warn" },
      ]),
    );
  });

  test("ends only the watch when the code the worker loads calls process.exit", async () => {
    const file = workerFile("exits", "process.exit(3);");

    const events = await collect(startWatchWorker(input, { workerFile: file, buildRoot }).events);

    expect(events.at(-1)).toEqual({ type: "exit", code: 3 });
  });

  test("reports an uncaught error as a note, then the exit", async () => {
    const file = workerFile("throws", `throw new Error("cannot load config");`);

    const events = await collect(startWatchWorker(input, { workerFile: file, buildRoot }).events);

    expect(events).toEqual([
      { type: "note", text: "cannot load config" },
      { type: "exit", code: 1 },
    ]);
  });

  test("asks the worker to stop, and ends once it does", async () => {
    const file = workerFile(
      "stops",
      `import { parentPort } from "node:worker_threads";
parentPort.on("message", (message) => { if (message.type === "stop") process.exit(0); });
parentPort.postMessage({ type: "ready", argFile: "a" });`,
    );
    const run = startWatchWorker(input, { workerFile: file, buildRoot });
    const seen: RunEvent[] = [];
    const done = (async () => {
      for await (const event of run.events) {
        seen.push(event);
        if (event.type === "ready") run.stop();
      }
    })();

    await done;

    expect(seen).toEqual([{ type: "ready" }, { type: "exit", code: 0 }]);
  });

  test("does not end a worker that says it is waiting for a login refresh, until the longer settle timeout", async () => {
    const file = workerFile(
      "settling",
      `import { parentPort } from "node:worker_threads";
parentPort.postMessage({ type: "ready", argFile: "a" });
parentPort.on("message", (message) => {
  if (message.type !== "stop") return;
  parentPort.postMessage({ type: "settling" });
  setTimeout(() => { console.log("refresh stored before exiting"); process.exit(0); }, 400);
});`,
    );
    const run = startWatchWorker(input, {
      workerFile: file,
      buildRoot,
      stopTimeoutMs: 100,
      settleTimeoutMs: 5000,
    });
    const seen: RunEvent[] = [];

    for await (const event of run.events) {
      seen.push(event);
      if (event.type === "ready") run.stop();
    }

    expect(seen).toContainEqual({ type: "note", text: "refresh stored before exiting" });
  });

  test("terminates a worker that says it is waiting for a login refresh but never finishes, after the settle timeout", async () => {
    const file = workerFile(
      "settling-forever",
      `import { parentPort } from "node:worker_threads";
parentPort.postMessage({ type: "ready", argFile: "a" });
parentPort.on("message", (message) => {
  if (message.type === "stop") parentPort.postMessage({ type: "settling" });
});`,
    );
    const run = startWatchWorker(input, {
      workerFile: file,
      buildRoot,
      stopTimeoutMs: 5000,
      settleTimeoutMs: 100,
    });
    const seen: RunEvent[] = [];

    for await (const event of run.events) {
      seen.push(event);
      if (event.type === "ready") run.stop();
    }

    expect(seen.at(-1)).toEqual({ type: "exit", code: 1 });
  });

  test("terminates a worker that does not stop in time", async () => {
    const file = workerFile(
      "stuck",
      `import { parentPort } from "node:worker_threads";
parentPort.on("message", () => {});
parentPort.postMessage({ type: "ready", argFile: "a" });`,
    );
    const run = startWatchWorker(input, { workerFile: file, buildRoot, stopTimeoutMs: 50 });
    const seen: RunEvent[] = [];

    for await (const event of run.events) {
      seen.push(event);
      if (event.type === "ready") run.stop();
    }

    expect(seen.at(-1)).toEqual({ type: "exit", code: 1 });
  });

  test("moves an idle watch to a fresh thread after the given number of runs, which does not run on start", async () => {
    const file = workerFile(
      "recycles",
      `import { parentPort, workerData } from "node:worker_threads";
parentPort.on("message", (message) => { if (message.type === "stop") process.exit(0); });
parentPort.postMessage({ type: "ready", argFile: "a" });
if (workerData.runOnStart === false) {
  setTimeout(() => console.log("fresh thread, runOnStart=" + workerData.runOnStart), 100);
} else {
  parentPort.postMessage({ type: "started" });
  parentPort.postMessage({ type: "finished", record: { success: true } });
}`,
    );
    const run = startWatchWorker(input, { workerFile: file, buildRoot, recycleAfterRuns: 1 });
    const seen: RunEvent[] = [];

    for await (const event of run.events) {
      seen.push(event);
      if (event.type === "note") run.stop();
    }

    expect(seen).toEqual([
      { type: "ready" },
      { type: "started" },
      { type: "finished", record: { success: true } },
      { type: "note", text: "fresh thread, runOnStart=false" },
      { type: "exit", code: 0 },
    ]);
  });

  test("does not move to a fresh thread after a failed run, which would not see the files the failed bundle left out", async () => {
    const file = workerFile(
      "no-move-after-failure",
      `import { parentPort, workerData } from "node:worker_threads";
parentPort.on("message", (message) => { if (message.type === "stop") process.exit(0); });
parentPort.postMessage({ type: "ready", argFile: "a" });
if (workerData.runOnStart === false) {
  console.log("fresh thread started");
} else {
  parentPort.postMessage({ type: "started" });
  parentPort.postMessage({ type: "failed", error: { error: { message: "bad import" } } });
}`,
    );
    const run = startWatchWorker(input, { workerFile: file, buildRoot, recycleAfterRuns: 1 });
    const seen: RunEvent[] = [];

    for await (const event of run.events) {
      seen.push(event);
      if (event.type === "failed") setTimeout(() => run.stop(), 300);
    }

    expect(seen.some((event) => event.type === "note")).toBe(false);
  });

  test("gives up the move when a change arrives before the fresh thread is ready", async () => {
    const file = workerFile(
      "gives-up",
      `import { parentPort, workerData } from "node:worker_threads";
parentPort.on("message", (message) => { if (message.type === "stop") process.exit(0); });
if (workerData.runOnStart === false) {
  setTimeout(() => {
    parentPort.postMessage({ type: "ready", argFile: "a" });
    console.log("fresh thread became ready");
  }, 300);
} else {
  parentPort.postMessage({ type: "ready", argFile: "a" });
  parentPort.postMessage({ type: "started" });
  parentPort.postMessage({ type: "finished", record: { success: true } });
  setTimeout(() => parentPort.postMessage({ type: "scheduled" }), 30);
}`,
    );
    const run = startWatchWorker(input, { workerFile: file, buildRoot, recycleAfterRuns: 1 });
    const seen: RunEvent[] = [];

    for await (const event of run.events) {
      seen.push(event);
      if (event.type === "scheduled") setTimeout(run.stop, 500);
    }
    await run.exited;

    expect(seen.map((event) => event.type)).toEqual([
      "ready",
      "started",
      "finished",
      "scheduled",
      "exit",
    ]);
  });

  test("asks the fresh thread it gives up to stop and lets it finish, instead of ending it at once, because it may be storing a refreshed login", async () => {
    const file = workerFile(
      "gives-up-gracefully",
      `import { parentPort, workerData } from "node:worker_threads";
if (workerData.runOnStart === false) {
  parentPort.on("message", (message) => {
    if (message.type === "stop") setTimeout(() => { console.log("fresh thread finished before exiting"); process.exit(0); }, 150);
  });
} else {
  parentPort.on("message", (message) => { if (message.type === "stop") process.exit(0); });
  parentPort.postMessage({ type: "ready", argFile: "a" });
  parentPort.postMessage({ type: "started" });
  parentPort.postMessage({ type: "finished", record: { success: true } });
  setTimeout(() => parentPort.postMessage({ type: "scheduled" }), 100);
}`,
    );
    const run = startWatchWorker(input, { workerFile: file, buildRoot, recycleAfterRuns: 1 });
    const seen: RunEvent[] = [];

    for await (const event of run.events) {
      seen.push(event);
      if (event.type === "scheduled") setTimeout(run.stop, 400);
    }

    expect(seen).toContainEqual({ type: "note", text: "fresh thread finished before exiting" });
  });

  test("does not let a fresh thread that was given up take over when it becomes ready late", async () => {
    const file = workerFile(
      "late-ready-after-give-up",
      `import { parentPort, workerData } from "node:worker_threads";
if (workerData.runOnStart === false) {
  parentPort.on("message", () => {});
  setTimeout(() => parentPort.postMessage({ type: "ready", argFile: "a" }), 300);
} else {
  parentPort.on("message", (message) => {
    if (message.type === "stop") { console.log("active thread asked to stop"); process.exit(0); }
  });
  parentPort.postMessage({ type: "ready", argFile: "a" });
  parentPort.postMessage({ type: "started" });
  parentPort.postMessage({ type: "finished", record: { success: true } });
  setTimeout(() => parentPort.postMessage({ type: "scheduled" }), 30);
}`,
    );
    const run = startWatchWorker(input, {
      workerFile: file,
      buildRoot,
      recycleAfterRuns: 1,
      stopTimeoutMs: 1000,
    });
    let stoppedAt = Number.POSITIVE_INFINITY;
    let askedAt = 0;

    for await (const event of run.events) {
      if (event.type === "scheduled") {
        setTimeout(() => {
          stoppedAt = Date.now();
          run.stop();
        }, 700);
      }
      if (event.type === "note") askedAt = Date.now();
    }
    await run.exited;

    expect(askedAt >= stoppedAt).toBe(true);
  });

  test("asks the fresh thread to stop when the active thread exits on its own before the fresh thread is ready, so none is left waiting for an activation that never comes", async () => {
    const marker = path.join(dir, "active-exits-first.marker");
    const file = workerFile(
      "active-exits-first",
      `import * as fs from "node:fs";
import { parentPort, workerData } from "node:worker_threads";
if (workerData.runOnStart === false) {
  parentPort.on("message", (message) => {
    if (message.type === "stop") { fs.writeFileSync(${JSON.stringify(marker)}, "stopped"); process.exit(0); }
  });
} else {
  parentPort.postMessage({ type: "ready", argFile: "a" });
  parentPort.postMessage({ type: "started" });
  parentPort.postMessage({ type: "finished", record: { success: true } });
  setTimeout(() => process.exit(1), 100);
}`,
    );
    const run = startWatchWorker(input, {
      workerFile: file,
      buildRoot,
      recycleAfterRuns: 1,
      stopTimeoutMs: 5000,
    });

    await collect(run.events);
    await run.exited;

    expect(fs.existsSync(marker)).toBe(true);
  });

  test("gives up the move when the fresh thread starts a run before it is ready, even if the active thread saw nothing", async () => {
    const file = workerFile(
      "successor-runs-first",
      `import { parentPort, workerData } from "node:worker_threads";
parentPort.on("message", (message) => { if (message.type === "stop") process.exit(0); });
if (workerData.runOnStart === false) {
  setTimeout(() => parentPort.postMessage({ type: "started" }), 30);
  setTimeout(() => {
    parentPort.postMessage({ type: "ready", argFile: "a" });
    console.log("fresh thread became ready");
  }, 300);
} else {
  parentPort.postMessage({ type: "ready", argFile: "a" });
  parentPort.postMessage({ type: "started" });
  parentPort.postMessage({ type: "finished", record: { success: true } });
}`,
    );
    const run = startWatchWorker(input, { workerFile: file, buildRoot, recycleAfterRuns: 1 });
    const seen: RunEvent[] = [];

    for await (const event of run.events) {
      seen.push(event);
      if (event.type === "finished") setTimeout(run.stop, 600);
    }
    await run.exited;

    expect(seen.map((event) => event.type)).toEqual(["ready", "started", "finished", "exit"]);
  });

  test("starts the fresh thread paused and activates it only once the old thread is gone", async () => {
    const file = workerFile(
      "activation",
      `import { parentPort, workerData } from "node:worker_threads";
parentPort.on("message", (message) => {
  if (message.type === "stop") process.exit(0);
  if (message.type === "activate") console.log("activated, startPaused=" + workerData.startPaused);
});
if (workerData.runOnStart === false) {
  setTimeout(() => parentPort.postMessage({ type: "ready", argFile: "a" }), 50);
} else {
  parentPort.postMessage({ type: "ready", argFile: "a" });
  parentPort.postMessage({ type: "started" });
  parentPort.postMessage({ type: "finished", record: { success: true } });
}`,
    );
    const run = startWatchWorker(input, { workerFile: file, buildRoot, recycleAfterRuns: 1 });
    const seen: RunEvent[] = [];

    for await (const event of run.events) {
      seen.push(event);
      if (event.type === "note") run.stop();
    }

    expect(seen).toEqual([
      { type: "ready" },
      { type: "started" },
      { type: "finished", record: { success: true } },
      { type: "note", text: "activated, startPaused=true" },
      { type: "exit", code: 0 },
    ]);
  });

  test("settles exited once every thread is gone after a stop", async () => {
    const file = workerFile(
      "exits-after-stop",
      `import { parentPort } from "node:worker_threads";
parentPort.on("message", (message) => { if (message.type === "stop") setTimeout(() => process.exit(0), 80); });
parentPort.postMessage({ type: "ready", argFile: "a" });`,
    );
    const run = startWatchWorker(input, { workerFile: file, buildRoot });
    let settled = false;
    void run.exited.then(() => {
      settled = true;
    });
    const seen: RunEvent[] = [];
    let settledAtStop: boolean | undefined;

    for await (const event of run.events) {
      seen.push(event);
      if (event.type === "ready") {
        settledAtStop = settled;
        run.stop();
      }
    }
    await run.exited;

    expect([seen.at(-1), settledAtStop, settled]).toEqual([{ type: "exit", code: 0 }, false, true]);
  });

  test("gives the worker its own build output directory and removes it when the worker is gone", async () => {
    const file = workerFile(
      "build-dir",
      `import * as fs from "node:fs";
fs.writeFileSync(process.env.TAILOR_BUILD_OUTPUT_DIR + "/marker", "x");
console.log(process.env.TAILOR_BUILD_OUTPUT_DIR);`,
    );
    const run = startWatchWorker(
      { ...input, env: { ...input.env, TAILOR_BUILD_OUTPUT_DIR: "/shared/build" } },
      { workerFile: file, buildRoot },
    );

    const events = await collect(run.events);
    await run.exited;

    const note = events.find((event) => event.type === "note");
    const dir = note && "text" in note ? note.text : "";
    expect([dir.startsWith(buildRoot), dir === "/shared/build", fs.existsSync(dir)]).toEqual([
      true,
      false,
      false,
    ]);
  });

  test("gives the replacement thread a build output directory of its own", async () => {
    const file = workerFile(
      "build-dir-recycle",
      `import { parentPort, workerData } from "node:worker_threads";
parentPort.on("message", (message) => { if (message.type === "stop") process.exit(0); });
console.log(process.env.TAILOR_BUILD_OUTPUT_DIR);
parentPort.postMessage({ type: "ready", argFile: "a" });
if (workerData.runOnStart !== false) {
  parentPort.postMessage({ type: "started" });
  parentPort.postMessage({ type: "finished", record: { success: true } });
}`,
    );
    const run = startWatchWorker(input, { workerFile: file, buildRoot, recycleAfterRuns: 1 });
    const dirs: string[] = [];

    for await (const event of run.events) {
      if (event.type === "note") dirs.push(event.text);
      if (dirs.length === 2) run.stop();
    }

    expect([dirs.length, new Set(dirs).size]).toEqual([2, 2]);
  });
});
