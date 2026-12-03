import { mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { preserveUnchangedMtimes } from "./generate-types";

const PAST_SECONDS = 1_000_000_000;

describe("preserveUnchangedMtimes", () => {
  let dir: string;
  let same: string;
  let changed: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "sdk-generated-types-"));
    same = join(dir, "same.generated.ts");
    changed = join(dir, "changed.generated.ts");
    for (const file of [same, changed]) {
      writeFileSync(file, "export type A = string;\n");
      utimesSync(file, PAST_SECONDS, PAST_SECONDS);
    }
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  const regenerate = () => {
    writeFileSync(same, "export type A = string;\n");
    writeFileSync(changed, "export type A = number;\n");
  };

  test("keeps the mtime of a file regenerated with the same bytes", () => {
    preserveUnchangedMtimes([same, changed], regenerate);

    expect(statSync(same).mtimeMs).toBe(PAST_SECONDS * 1000);
  });

  test("leaves a file regenerated with new bytes as written", () => {
    preserveUnchangedMtimes([same, changed], regenerate);

    expect(readFileSync(changed, "utf8")).toBe("export type A = number;\n");
    expect(statSync(changed).mtimeMs).toBeGreaterThan(PAST_SECONDS * 1000);
  });
});
