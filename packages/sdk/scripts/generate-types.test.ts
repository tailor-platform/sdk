import { readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { beforeEach, describe, expect, test } from "vitest";
import { preserveUnchangedMtimes } from "./generate-types";

const PAST_ATIME_SECONDS = 1_000_000_001;
const PAST_MTIME_SECONDS = 1_000_000_000;

describe("preserveUnchangedMtimes", () => {
  let dir: string;
  let same: string;
  let changed: string;

  beforeEach(() => {
    dir = tempDirForTest("sdk-generated-types-");
    same = join(dir, "same.generated.ts");
    changed = join(dir, "changed.generated.ts");
    for (const file of [same, changed]) {
      writeFileSync(file, "export type A = string;\n");
      utimesSync(file, PAST_ATIME_SECONDS, PAST_MTIME_SECONDS);
    }
  });

  const regenerate = () => {
    writeFileSync(same, "export type A = string;\n");
    writeFileSync(changed, "export type A = number;\n");
  };

  test("keeps the atime and mtime of a file regenerated with the same bytes", () => {
    preserveUnchangedMtimes([same, changed], regenerate);

    expect(statSync(same).atimeMs).toBe(PAST_ATIME_SECONDS * 1000);
    expect(statSync(same).mtimeMs).toBe(PAST_MTIME_SECONDS * 1000);
  });

  test("leaves a file regenerated with new bytes as written", () => {
    preserveUnchangedMtimes([same, changed], regenerate);

    expect(readFileSync(changed, "utf8")).toBe("export type A = number;\n");
    expect(statSync(changed).mtimeMs).toBeGreaterThan(PAST_MTIME_SECONDS * 1000);
  });
});
