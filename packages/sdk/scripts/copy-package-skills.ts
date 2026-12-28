import { cpSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Copy the bundled agent skills to `skills/`, the only directory pnpm links skills from.
 * A committed `skills/` here would give `gh skill install` a second `tailor` next to the root mirror.
 * @param packageDir - Root directory of the SDK package
 */
export function copyPackageSkills(packageDir: string): void {
  const target = join(packageDir, "skills");
  rmSync(target, { recursive: true, force: true });
  cpSync(join(packageDir, "agent-skills"), target, { recursive: true });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  copyPackageSkills(join(import.meta.dirname, ".."));
}
