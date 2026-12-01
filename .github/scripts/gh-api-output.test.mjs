import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";

const workflowsDir = new URL("../workflows/", import.meta.url);

const writes = readdirSync(workflowsDir)
  .filter((file) => /\.ya?ml$/.test(file))
  .flatMap((file) =>
    readFileSync(new URL(file, workflowsDir), "utf8")
      .replace(/\\\n\s*/g, " ")
      .split("\n")
      .filter((line) => /\bgh api\b.*--method[ =](POST|PATCH|PUT|DELETE)\b/.test(line))
      .map((line) => `${file}: ${line.trim()}`),
  );

test("gh api writes in workflows pass --silent, since the runner runs ##[command] text quoted in a printed response", () => {
  assert.ok(writes.length > 0);
  assert.deepEqual(
    writes.filter((write) => !/\s--silent\b/.test(write)),
    [],
  );
});
