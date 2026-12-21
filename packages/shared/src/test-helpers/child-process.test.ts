import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { expect, test } from "vitest";
import { isProcessRunning, waitForPidFile } from "./child-process";
import { tempDirForTest } from "./temp-dir";

test("waits until the file holds the pid, not only until it exists", async () => {
  const pidFile = path.join(tempDirForTest("child-process-"), "pid");
  fs.writeFileSync(pidFile, "");
  setTimeout(() => fs.writeFileSync(pidFile, "4321"), 100);

  expect(await waitForPidFile(pidFile)).toBe(4321);
});

test("reports whether the process runs", async () => {
  expect(isProcessRunning(process.pid)).toBe(true);

  const child = spawn(process.execPath, ["-e", ""]);
  await once(child, "exit");
  expect(isProcessRunning(child.pid!)).toBe(false);
});

test("rethrows what process.kill throws for anything but a missing process", () => {
  expect(() => isProcessRunning(Number.NaN)).toThrow(TypeError);
});
