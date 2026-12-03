import { execSync } from "node:child_process";
import { readdirSync, readFileSync, statSync, utimesSync } from "node:fs";

const TYPES_DIR = "src/types";

/**
 * Run `regenerate`, then give each of `files` it left byte-identical its earlier timestamps back.
 * @param files - Files `regenerate` may rewrite
 * @param regenerate - Rewrites the files
 */
export function preserveUnchangedMtimes(files: string[], regenerate: () => void): void {
  const before = files.map((file) => ({ file, stats: statSync(file), bytes: readFileSync(file) }));
  regenerate();
  for (const { file, bytes, stats } of before) {
    if (readFileSync(file).equals(bytes)) {
      utimesSync(file, stats.atimeMs / 1000, stats.mtimeMs / 1000);
    }
  }
}

function generatedFiles(): string[] {
  return readdirSync(TYPES_DIR)
    .filter((name) => name.endsWith(".generated.ts"))
    .map((name) => `${TYPES_DIR}/${name}`);
}

if (import.meta.main) {
  try {
    preserveUnchangedMtimes(generatedFiles(), () => {
      execSync("zinfer", { stdio: "inherit" });
      const files = generatedFiles();
      if (files.length) execSync(`pnpm oxfmt --write ${files.join(" ")}`, { stdio: "inherit" });
    });
  } catch (error) {
    if (!(error instanceof Error && "status" in error && typeof error.status === "number")) {
      throw error;
    }
    process.exitCode = error.status;
  }
}
