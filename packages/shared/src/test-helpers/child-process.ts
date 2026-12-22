import * as fs from "node:fs";
import { vi } from "vitest";

/**
 * Waits until a child process has written its pid to a file, and returns it.
 * @param file - File the child writes `String(process.pid)` to
 * @returns The pid the file holds
 */
export async function waitForPidFile(file: string): Promise<number> {
  return await vi.waitFor(
    () => {
      const content = fs.readFileSync(file, "utf8");
      if (!content) throw new Error(`${file} is still empty`);
      return Number(content);
    },
    { timeout: 5000 },
  );
}

/**
 * Whether a process with this pid is running.
 * @param pid - Process id
 * @returns True while the process exists
 */
export function isProcessRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

/**
 * Lines of an ES module script that start a detached process holding the script's stdout and
 * stderr open for 30 seconds, and write that process's pid to a file.
 * @param pidFile - File the script writes the pid to
 * @returns Source lines to put at the start of the script
 */
export function leaveProcessHoldingOutput(pidFile: string): string {
  return [
    `import { spawn as spawnHolder } from "node:child_process";`,
    `import { writeFileSync as writeHolderPid } from "node:fs";`,
    `const holder = spawnHolder(process.execPath, ["-e", "setTimeout(() => {}, 30_000)"], { detached: true, stdio: ["ignore", "inherit", "inherit"] });`,
    `holder.unref();`,
    `writeHolderPid(${JSON.stringify(pidFile)}, String(holder.pid));`,
    "",
  ].join("\n");
}

/**
 * Stops the process whose pid a file holds, if the file exists and the process still runs.
 * @param pidFile - File holding the pid
 */
export function killProcessInPidFile(pidFile: string): void {
  if (!fs.existsSync(pidFile)) return;
  const pid = Number(fs.readFileSync(pidFile, "utf8"));
  if (pid > 0 && isProcessRunning(pid)) process.kill(pid, "SIGKILL");
}
