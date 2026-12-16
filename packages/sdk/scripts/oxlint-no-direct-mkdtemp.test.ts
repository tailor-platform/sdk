import { describe, expect, test } from "vitest";
import { lintMessagesWithLocalRule, lintWithLocalRule } from "./test-helpers/local-rule";

const fixture = [
  'fs.mkdtempSync(path.join(os.tmpdir(), "a-"));',
  'mkdtempSync(join(root, "b-"));',
  'await fs.promises.mkdtemp(path.join(import.meta.dirname, ".c-"));',
  "mkdtemp(prefix);",
  'fs.mkdtempDisposableSync(path.join(__dirname, "d-"));',
  "await fs.promises.mkdtempDisposable(dir);",
  'fs.mkdtempSync(path.join(fs.mkdtempSync(path.join(os.tmpdir(), "e-")), "nested-"));',
  'makeTempDir("f-", { parent: import.meta.dirname });',
  'vi.mocked(mkdtemp).mockResolvedValue("/tmp/tailor-query-123");',
  "vi.mocked(fs.promises.mkdtemp).mockReset();",
  'path.join(tmpdir(), "missing");',
  'createFactory()("g-");',
  'fs["mkdtempSync"](dir);',
  "",
].join("\n");

function lint(level: "error" | "off") {
  return lintWithLocalRule({
    rule: "no-direct-mkdtemp",
    level,
    fileName: "src/cli/commands/command.test.ts",
    source: fixture,
  });
}

describe("local/no-direct-mkdtemp", () => {
  test("flags every mkdtemp call, whatever its parent directory", () => {
    expect(lint("error")).toEqual(
      [1, 2, 3, 4, 5, 6, 7, 7].map((line) => ({ rule: "local(no-direct-mkdtemp)", line })),
    );
  });

  test("tells the user which directories makeTempDir() is still for", () => {
    const [first] = lintMessagesWithLocalRule({
      rule: "no-direct-mkdtemp",
      level: "error",
      fileName: "src/cli/commands/command.test.ts",
      source: "mkdtemp(prefix);\n",
    });
    expect(first?.message).toContain("inside one of the directories these helpers remove.");
  });

  test("reports nothing when disabled, so the fixture itself is clean", () => {
    expect(lint("off")).toEqual([]);
  });
});
