import * as fs from "node:fs";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { literalFilePattern } from "./literal-file-pattern";
import { tempDirForTest } from "./test-helpers/temp-dir";

describe("literalFilePattern", () => {
  test.each([
    { name: "app [old]", siblings: ["app o"] },
    { name: "a!(b)", siblings: ["ac"] },
    { name: "x {1..3}", siblings: ["x 1", "x 3"] },
    { name: "x {a,b}", siblings: ["x a", "x b", "x {a-b}", "x {a+b}", "x {a、b}", "x {ab}"] },
    { name: "{a}, {b,c}", siblings: ["{a}, b", "{a}- {b,c}"] },
    { name: "a{b,c", siblings: ["ab", "a{b-c"] },
  ])("matches a file in $name and none in $siblings", ({ name, siblings }) => {
    const root = tempDirForTest("literal-file-pattern-");
    const [file, ...others] = [name, ...siblings].map((dir) => path.join(root, dir, "a.ts"));
    for (const each of [file!, ...others]) {
      fs.mkdirSync(path.dirname(each));
      fs.writeFileSync(each, "");
    }

    const pattern = literalFilePattern(file!);

    expect(fs.globSync(pattern)).toEqual([file]);
    expect([file!, ...others].filter((each) => path.matchesGlob(each, pattern))).toEqual([file]);
  });

  test("writes a pattern without invisible characters, since error messages suggest it", () => {
    expect(literalFilePattern("x {a,b}/c.ts")).not.toMatch(/\p{C}/u);
  });

  test("returns a path that no pattern syntax changes as it is, commas included", () => {
    expect(literalFilePattern("a,b/c.ts")).toBe("a,b/c.ts");
  });
});
