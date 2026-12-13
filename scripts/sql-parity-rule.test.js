import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function read(file) {
  return readFileSync(`${repoRoot}/${file}`, "utf8");
}

test("the sql-parity rule's docs paths are exactly the pages documented() reasons name", () => {
  const source = read("packages/sdk/e2e/sql-parity.test.ts");
  expect(
    (source.match(/[\w./-]*\.md\b/g) ?? []).filter((t) => !t.startsWith("packages/sdk/docs/")),
    "name each page in a documented() reason by its repository path",
  ).toEqual([]);
  const named = source.match(/packages\/sdk\/docs\/[\w./-]+\.md/g);
  const rule = JSON.parse(read(".agents/rules.json")).rules.find((r) => r.name === "sql-parity");
  const docsPaths = rule.paths.filter((p) => p.startsWith("packages/sdk/docs/"));
  expect(
    docsPaths.toSorted(),
    "make the sql-parity rule's packages/sdk/docs/ paths in .agents/rules.json exactly the pages documented() reasons name, then run `pnpm agent:rules:update`",
  ).toEqual([...new Set(named)].toSorted());
});
