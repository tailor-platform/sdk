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
