import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * List the SDK plugin packages in this repository, which CI builds, previews, and checks for changesets.
 * @returns Each `packages/sdk-plugin-*` package's directory name and npm name
 */
export function pluginPackages() {
  return globSync("packages/sdk-plugin-*/package.json", { cwd: repoRoot })
    .toSorted()
    .map((file) => ({
      dir: file.split(/[\\/]/)[1],
      name: JSON.parse(readFileSync(`${repoRoot}/${file}`, "utf8")).name,
    }));
}
