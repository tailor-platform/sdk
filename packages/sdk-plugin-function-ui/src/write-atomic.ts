import * as fs from "node:fs";

/**
 * Replace a file in one step, so a reader never sees half of it.
 * The permissions of the file being replaced are kept: a rename alone would give the new file
 * the process umask, which can make a private (0600) file readable by other users.
 * @param file - The file to write
 * @param content - What it holds afterwards
 */
export function writeAtomic(file: string, content: string): void {
  const temporary = `${file}.${process.pid}.tmp`;
  let mode: number | undefined;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  fs.writeFileSync(temporary, content, mode === undefined ? undefined : { mode });
  if (mode !== undefined) fs.chmodSync(temporary, mode);
  fs.renameSync(temporary, file);
}
