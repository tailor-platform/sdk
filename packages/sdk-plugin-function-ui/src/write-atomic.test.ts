import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { aroundAll, describe, expect, test } from "vitest";
import { writeAtomic } from "./write-atomic";

let dir: string;

aroundAll(async (runSuite) => {
  using tmp = tempDir("write-atomic-");
  dir = tmp.dir;
  await runSuite();
});

describe("writeAtomic", () => {
  test.skipIf(process.platform === "win32")(
    "keeps the permissions of the file it replaces, so a private file does not become readable by others",
    () => {
      const file = path.join(dir, "private.json");
      fs.writeFileSync(file, "old", { mode: 0o600 });
      fs.chmodSync(file, 0o600);

      writeAtomic(file, "new");

      expect([fs.readFileSync(file, "utf8"), fs.statSync(file).mode & 0o777]).toEqual([
        "new",
        0o600,
      ]);
    },
  );

  test("creates a missing file and leaves no temporary file behind", () => {
    const file = path.join(dir, "fresh.json");

    writeAtomic(file, "content");

    expect([
      fs.readFileSync(file, "utf8"),
      fs.readdirSync(dir).filter((n) => n.endsWith(".tmp")),
    ]).toEqual(["content", []]);
  });
});
