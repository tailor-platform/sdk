import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { expect, test, vi } from "vitest";
import { runSeedApplyProcess } from "./apply-process";

function entryPrinting(source: string): string {
  const file = path.join(tempDirForTest("seed-apply-process-"), "entry.mjs");
  writeFileSync(file, source);
  return file;
}

test("returns the exit code and the output of the process with the colors removed", async () => {
  const entry = entryPrinting(`
console.log("\\u001b[32m✓ Item: 1 rows inserted\\u001b[39m");
console.error("Seed failed: row 2 is invalid");
process.exit(1);
`);
  const result = await runSeedApplyProcess({ entry, args: [], env: {} });
  expect(result.exitCode).toBe(1);
  expect(result.output).toContain("✓ Item: 1 rows inserted");
  expect(result.output).toContain("Seed failed: row 2 is invalid");
  expect(result.output).not.toContain("\u001b");
});

test("passes the arguments and only the given environment to the process", async () => {
  const entry = entryPrinting(`
console.log(JSON.stringify({ args: process.argv.slice(2), token: process.env.TAILOR_PLATFORM_TOKEN ?? null, profile: process.env.TAILOR_PLATFORM_PROFILE ?? null }));
`);
  const result = await runSeedApplyProcess({
    entry,
    args: ["apply", "--profile=dev"],
    env: { TAILOR_PLATFORM_PROFILE: "dev" },
  });
  expect(result.exitCode).toBe(0);
  expect(JSON.parse(result.output.trim())).toEqual({
    args: ["apply", "--profile=dev"],
    token: null,
    profile: "dev",
  });
});

test("keeps only the end of a very long output", async () => {
  const entry = entryPrinting(`
process.stdout.write("x".repeat(300000) + "THE END");
`);
  const result = await runSeedApplyProcess({ entry, args: [], env: {}, maxOutput: 1000 });
  expect(result.output.length).toBeLessThanOrEqual(1100);
  expect(result.output.endsWith("THE END")).toBe(true);
});

test("stops the process when the signal aborts", async () => {
  const entry = entryPrinting(`
setInterval(() => {}, 1000);
console.log("started");
`);
  const controller = new AbortController();
  const running = runSeedApplyProcess({
    entry,
    args: [],
    env: {},
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 300);
  const result = await running;
  expect(result.exitCode).not.toBe(0);
});

test.skipIf(process.platform === "win32")(
  "runs the process outside the terminal's process group so Ctrl+C does not reach it",
  async () => {
    const entry = entryPrinting(`
import { execFileSync } from "node:child_process";
console.log(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim());
`);
    const own = execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], {
      encoding: "utf8",
    }).trim();
    const result = await runSeedApplyProcess({ entry, args: [], env: process.env });
    expect(result.output.trim()).not.toBe(own);
  },
);

test("keeps a character that arrives split across two chunks", async () => {
  const entry = entryPrinting(`
const bytes = Buffer.from("✓ done");
process.stdout.write(bytes.subarray(0, 1));
setTimeout(() => process.stdout.write(bytes.subarray(1)), 100);
`);
  const result = await runSeedApplyProcess({ entry, args: [], env: {} });
  expect(result.output).toBe("✓ done");
});

test.skipIf(process.platform === "win32")(
  "waits for the process to exit after the signal aborts and keeps what it printed on the way out",
  async () => {
    const ready = path.join(tempDirForTest("seed-apply-ready-"), "ready");
    const entry = entryPrinting(`
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {
  setTimeout(() => {
    console.log("cleaned up");
    process.exit(0);
  }, 300);
  },
);
writeFileSync(${JSON.stringify(ready)}, "");
setInterval(() => {}, 1000);
`);
    const controller = new AbortController();
    const running = runSeedApplyProcess({ entry, args: [], env: {}, signal: controller.signal });
    while (!existsSync(ready)) await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    const result = await running;
    expect(result.output).toContain("cleaned up");
  },
);

test("stops the process when the parent exits, so it does not keep writing with nobody reading", async () => {
  const dir = tempDirForTest("seed-apply-parent-exit-");
  const pidFile = path.join(dir, "child.pid");
  const entry = entryPrinting(`
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`);
  const parent = path.join(dir, "parent.mjs");
  writeFileSync(
    parent,
    `
import { existsSync } from "node:fs";
import { runSeedApplyProcess } from ${JSON.stringify(fileURLToPath(new URL("./apply-process.ts", import.meta.url)))};
void runSeedApplyProcess({ entry: ${JSON.stringify(entry)}, args: [], env: {} });
while (!existsSync(${JSON.stringify(pidFile)})) await new Promise((resolve) => setTimeout(resolve, 20));
process.exit(130);
`,
  );
  const exited = spawnSync(process.execPath, [parent], { encoding: "utf8" });
  expect(exited.status).toBe(130);
  const pid = Number(readFileSync(pidFile, "utf8"));
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 40 && alive(); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  expect(alive()).toBe(false);
});

test.skipIf(process.platform === "win32")(
  "kills a process that ignores the stop signal once the grace period is over",
  async () => {
    const ready = path.join(tempDirForTest("seed-apply-ignore-"), "ready");
    const entry = entryPrinting(`
import { writeFileSync } from "node:fs";
process.on("SIGTERM", () => {});
writeFileSync(${JSON.stringify(ready)}, "");
setInterval(() => {}, 1000);
`);
    const controller = new AbortController();
    const running = runSeedApplyProcess({
      entry,
      args: [],
      env: {},
      signal: controller.signal,
      killAfterMs: 200,
    });
    while (!existsSync(ready)) await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();
    const result = await running;
    expect(result.exitCode).toBeNull();
  },
);

test.skipIf(process.platform === "win32")(
  "does not force-kill a process that already exited when the shared signal aborts later",
  async () => {
    const entry = entryPrinting(`console.log("done");`);
    const controller = new AbortController();
    const kill = vi.spyOn(process, "kill");
    await runSeedApplyProcess({
      entry,
      args: [],
      env: {},
      signal: controller.signal,
      killAfterMs: 50,
    });
    controller.abort();
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(kill).not.toHaveBeenCalledWith(expect.anything(), "SIGKILL");
    kill.mockRestore();
  },
);
