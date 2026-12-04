// oxlint-disable typescript/no-deprecated -- Verify the deprecated seed subpath still works until it is removed.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { beforeEach, describe, expect, test } from "vitest";
import { hookSeedRows } from "./index";

describe("hookSeedRows", () => {
  let dir: string;
  beforeEach(() => {
    dir = tempDirForTest("hook-seed-rows-");
  });

  test("applies the schema hook to each row", async () => {
    writeFileSync(
      join(dir, "_User.schema.ts"),
      "export const hook = (row: Record<string, unknown>) => ({ ...row, password: 'x' });\n",
    );
    expect(await hookSeedRows({ schemaDir: dir, table: "_User", rows: [{ name: "a" }] })).toEqual([
      { name: "a", password: "x" },
    ]);
  });

  test("returns the rows unchanged when there is no schema file", async () => {
    expect(await hookSeedRows({ schemaDir: dir, table: "_User", rows: [{ name: "a" }] })).toEqual([
      { name: "a" },
    ]);
  });
});
