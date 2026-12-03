import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "pathe";
import { afterAll, afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { createFunctionRun } from "./function-run";
import type { RunEvent, RunHandle } from "./run-types";

let base: string;

beforeAll(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "function-run-")));
});

afterAll(() => {
  fs.rmSync(base, { recursive: true, force: true });
});

function runExitingWhen(exited: Promise<void>): RunHandle {
  const queue: RunEvent[] = [];
  let wake: (() => void) | undefined;
  return {
    events: (async function* () {
      for (;;) {
        const event = queue.shift();
        if (event === undefined) {
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
          continue;
        }
        yield event;
        if (event.type === "exit") return;
      }
    })(),
    stop: () => {
      queue.push({ type: "exit", code: null });
      wake?.();
    },
    exited,
  };
}

function idleRun(): RunHandle {
  return runExitingWhen(Promise.resolve());
}

describe("close", () => {
  test("leaves the result file saying the watch stopped because the server shut down", async () => {
    const projectDir = fs.mkdtempSync(path.join(base, "project-"));
    const tab = await createFunctionRun({
      projectDir,
      watch: true,
      getSelection: () => ({ profile: "test" }),
      onSelectionChange: () => () => {},
      noWorkspaceReason: "Select a workspace.",
      pageFile: path.join(projectDir, "page.html"),
      startRun: idleRun,
    });
    const resultFile = path.join(projectDir, tab.paths.resultFile);
    const before = JSON.parse(fs.readFileSync(resultFile, "utf8"));

    await tab.close();

    const after = JSON.parse(fs.readFileSync(resultFile, "utf8"));
    expect([before.status, before.running, after.status, after.running, after.reason]).toEqual([
      "watching",
      true,
      "stopped",
      false,
      "The server was shut down.",
    ]);
  });
});

describe("close waiting for the watch", () => {
  test("resolves only once the watch has exited, so the process does not end while it stores a refreshed login", async () => {
    const projectDir = fs.mkdtempSync(path.join(base, "project-"));
    let exit: () => void = () => {};
    const exited = new Promise<void>((resolve) => {
      exit = resolve;
    });
    const tab = await createFunctionRun({
      projectDir,
      watch: true,
      getSelection: () => ({ profile: "test" }),
      onSelectionChange: () => () => {},
      noWorkspaceReason: "Select a workspace.",
      pageFile: path.join(projectDir, "page.html"),
      startRun: () => runExitingWhen(exited),
    });

    const closing = tab.close();
    const settled: boolean[] = [];
    void closing.then(() => settled.push(true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const beforeExit = settled.length;
    exit();
    await closing;

    expect([beforeExit, settled.length]).toEqual([0, 1]);
  });
});

describe("a function file that is a symbolic link", () => {
  test("edits the file the link points to, so a save does not replace the link", async () => {
    const projectDir = fs.mkdtempSync(path.join(base, "project-"));
    const target = path.join(projectDir, "real", "fn.ts");
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, "export default 1;\n");
    const link = path.join(projectDir, "link.ts");
    fs.symlinkSync(target, link);
    const tab = await createFunctionRun({
      projectDir,
      file: link,
      watch: false,
      getSelection: () => ({}),
      onSelectionChange: () => () => {},
      noWorkspaceReason: "Select a workspace.",
      pageFile: path.join(projectDir, "page.html"),
      startRun: idleRun,
    });

    await tab.handler(
      new Request("http://127.0.0.1:7777/file", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ code: "export default 2;\n" }),
      }),
    );
    await tab.close();

    expect([
      fs.lstatSync(link).isSymbolicLink(),
      fs.readFileSync(target, "utf8"),
      tab.paths.absolute?.file,
    ]).toEqual([true, "export default 2;\n", fs.realpathSync(target)]);
  });
});

describe("a function file given as a relative path", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("is taken from the working directory, not from the project directory", async () => {
    const projectDir = fs.mkdtempSync(path.join(base, "project-"));
    const workDir = fs.mkdtempSync(path.join(base, "work-"));
    fs.writeFileSync(path.join(workDir, "fn.ts"), "export default 1;\n");
    vi.spyOn(process, "cwd").mockReturnValue(workDir);
    const tab = await createFunctionRun({
      projectDir,
      file: "fn.ts",
      watch: false,
      getSelection: () => ({}),
      onSelectionChange: () => () => {},
      noWorkspaceReason: "Select a workspace.",
      pageFile: path.join(projectDir, "page.html"),
      startRun: idleRun,
    });
    await tab.close();

    expect(tab.paths.absolute?.file).toBe(fs.realpathSync(path.join(workDir, "fn.ts")));
  });
});
