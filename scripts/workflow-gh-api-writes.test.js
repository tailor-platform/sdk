import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";

const workflowsDir = new URL("../.github/workflows/", import.meta.url);

const writes = readdirSync(workflowsDir)
  .filter((file) => /\.ya?ml$/.test(file))
  .flatMap((file) =>
    readFileSync(new URL(file, workflowsDir), "utf8")
      .replace(/\\\n\s*/g, " ")
      .split("\n")
      .filter((line) => /\bgh api\b.*--method[ =](POST|PATCH|PUT|DELETE)\b/.test(line))
      .map((line) => `${file}: ${line.trim()}`),
  );

describe("gh api writes in workflows", () => {
  test("pass --silent, since the runner runs ##[command] text quoted in a printed response", () => {
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.filter((write) => !/\s--silent\b/.test(write))).toEqual([]);
  });
});
