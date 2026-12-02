import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { upsertAgentsMdBlock } from "@tailor-platform/shared/agents-md";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { copyProject } from "./copy";

vi.mock("@clack/prompts", () => ({ spinner: () => ({ start: vi.fn(), stop: vi.fn() }) }));

describe("copyProject", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "create-sdk-copy-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("points coding agents at the docs of the installed SDK", async () => {
    const templateDir = join(dir, "template");
    const projectDir = join(dir, "project");
    mkdirSync(templateDir);
    writeFileSync(join(templateDir, "package.json"), "{}");

    await copyProject({
      projectName: "project",
      projectDir,
      templateName: "template",
      templateDir,
    });

    const agents = readFileSync(join(projectDir, "AGENTS.md"), "utf-8");
    expect(agents).toContain("- Check your changes with the scripts in `package.json`.");
    expect(agents).toContain("node_modules/@tailor-platform/sdk/docs/");
    expect(upsertAgentsMdBlock(agents), "tailor skills sync leaves it as it is").toBe(agents);
  });
});
