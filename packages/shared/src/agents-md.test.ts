import { existsSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { removeAgentsMdBlock, upsertAgentsMdBlock } from "./agents-md";

const BLOCK_ONLY = upsertAgentsMdBlock("") ?? "";

describe("upsertAgentsMdBlock", () => {
  test("names paths that exist in the SDK package", () => {
    const sdkDir = join(import.meta.dirname, "..", "..", "sdk");
    const sdkPaths = [
      ...BLOCK_ONLY.matchAll(/node_modules\/@tailor-platform\/sdk\/([^\s`]+)/g),
    ].map(([, path]) => String(path));
    expect(sdkPaths).toEqual(["agent-skills/tailor/SKILL.md", "docs/"]);
    expect(sdkPaths.filter((path) => !existsSync(join(sdkDir, path)))).toEqual([]);
  });

  test("appends the block after the existing text", () => {
    expect(upsertAgentsMdBlock("# Mine\n\nText\n")).toBe(`# Mine\n\nText\n\n${BLOCK_ONLY}`);
  });

  test("replaces an older block and keeps the text around it", () => {
    const older = "Before\n\n<!-- tailor-sdk:start -->\nold\n<!-- tailor-sdk:end -->\n\nAfter\n";

    const updated = upsertAgentsMdBlock(older);

    expect(updated).toBe(`Before\n\n${BLOCK_ONLY}\nAfter\n`);
    expect(upsertAgentsMdBlock(updated ?? "")).toBe(updated);
  });

  test("follows the line endings of the file", () => {
    const updated = upsertAgentsMdBlock("# Mine\r\n") ?? "";

    expect(updated.replaceAll("\r\n", "")).not.toContain("\n");
    expect(upsertAgentsMdBlock(updated)).toBe(updated);
  });

  test.each([
    ["a start without an end", "<!-- tailor-sdk:start -->\ntext\n"],
    ["an end without a start", "<!-- tailor-sdk:end -->\ntext\n"],
    ["an end before its start", "<!-- tailor-sdk:end -->\n<!-- tailor-sdk:start -->\n"],
    ["two blocks", `${BLOCK_ONLY}${BLOCK_ONLY}`],
  ])("returns undefined for %s", (_name, content) => {
    expect(upsertAgentsMdBlock(content)).toBeUndefined();
    expect(removeAgentsMdBlock(content)).toBeUndefined();
  });
});

describe("removeAgentsMdBlock", () => {
  test("leaves nothing of a file that holds only the block", () => {
    expect(removeAgentsMdBlock(BLOCK_ONLY)).toBe("");
  });

  test("leaves the text around the block", () => {
    expect(removeAgentsMdBlock(`Before\n\n${BLOCK_ONLY}\nAfter\n`)).toBe("Before\n\nAfter\n");
    expect(removeAgentsMdBlock(upsertAgentsMdBlock("Before\n") ?? "")).toBe("Before\n");
  });

  test("follows the line endings of the file", () => {
    const content = `Before\r\n\r\n${upsertAgentsMdBlock("\r\n") ?? ""}\r\nAfter\r\n`;

    expect(removeAgentsMdBlock(content)).toBe("Before\r\n\r\nAfter\r\n");
  });

  test("keeps the indentation of the text after the block", () => {
    expect(removeAgentsMdBlock(`Before\n\n${BLOCK_ONLY}\n    code\n`)).toBe("Before\n\n    code\n");
  });

  test("leaves a file without the block as it is", () => {
    expect(removeAgentsMdBlock("Text\n\n\n")).toBe("Text\n\n\n");
  });
});
