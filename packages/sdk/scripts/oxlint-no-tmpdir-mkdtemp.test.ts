import { describe, expect, test } from "vitest";
import { lintWithLocalRule } from "./test-helpers/local-rule";

const fixture = [
  'fs.mkdtempSync(path.join(os.tmpdir(), "a-"));',
  'mkdtempSync(join(tmpdir(), "b-"));',
  'await fs.promises.mkdtemp(path.join(os.tmpdir(), "c-"));',
  "await fsp.mkdtemp(`${os.tmpdir()}/d-`);",
  'mkdtemp(tmpdir() + "/e-");',
  'fs.realpathSync(fs.mkdtempSync(path.resolve(os.tmpdir(), "f-")));',
  'fs.mkdtempDisposableSync(path.join(os.tmpdir(), "g-"));',
  'await fs.promises.mkdtempDisposable(path.join(os.tmpdir(), "h-"));',
  'fs.mkdtempSync(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "i-")), "nested-"));',
  'fs.mkdtempSync(path.join(root, "j-"));',
  'fs.mkdtempSync(path.join(import.meta.dirname, ".k-"));',
  'makeTempDir("l-");',
  'path.join(tmpdir(), "missing");',
  'fs.mkdtempSync(path.join(root, "m-"), { encoding: os.tmpdir() });',
  "createFactory()(os.tmpdir());",
  "",
].join("\n");

function lint(level: "error" | "off") {
  return lintWithLocalRule({
    rule: "no-tmpdir-mkdtemp",
    level,
    fileName: "src/cli/commands/command.test.ts",
    source: fixture,
  });
}

describe("local/no-tmpdir-mkdtemp", () => {
  test("flags mkdtemp calls whose prefix is under the OS temp directory", () => {
    expect(lint("error")).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 8, 9].map((line) => ({ rule: "local(no-tmpdir-mkdtemp)", line })),
    );
  });

  test("reports nothing when disabled, so the fixture itself is clean", () => {
    expect(lint("off")).toEqual([]);
  });
});
