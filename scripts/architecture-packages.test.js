import { globSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function packagesInTree() {
  const lines = readFileSync(`${repoRoot}/docs/architecture.md`, "utf8").split("\n");
  const start = lines.indexOf("packages/");
  if (start < 0) throw new Error("no packages/ tree in docs/architecture.md");
  const entries = [];
  for (const line of lines.slice(start + 1)) {
    const entry = /^[├└]── ([^/\s]+)\//.exec(line);
    if (!entry) break;
    entries.push(entry[1]);
  }
  return entries;
}

test("the package tree in docs/architecture.md lists every package", () => {
  const packages = globSync("packages/*/package.json", { cwd: repoRoot }).map(
    (file) => file.split(/[\\/]/)[1],
  );
  expect(packagesInTree().toSorted()).toEqual(packages.toSorted());
});
