import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { extractFields, isLazyCommand, runCommand } from "@politty/zod";
import { upsertAgentsMdBlock } from "@tailor-platform/shared/agents-md";
import { dirname, join } from "pathe";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { mainCommand } from "./main";
import { commonArgs } from "./shared/args";
import { logger } from "./shared/logger";
import { captureStderr } from "./shared/test-helpers/capture-output";
import { tempCwd } from "./shared/test-helpers/temp-cwd";
import type { AnyCommand, RunResult, SubCommandValue } from "@politty/zod";

vi.mock("@politty/zod", async () => {
  const actual = await vi.importActual("@politty/zod");
  return { ...actual, runMain: vi.fn() };
});

// Parse global args the same way the CLI runner does.
const testGlobalArgs = z.strictObject(commonArgs);

async function resolveCommand(cmd: SubCommandValue): Promise<AnyCommand> {
  if (isLazyCommand(cmd)) {
    return await cmd.load();
  }
  if (typeof cmd === "function") {
    return await cmd();
  }
  return cmd;
}

function expectDefined<T>(value: T | undefined): T {
  expect(value).toBeDefined();
  return value as T;
}

function expectCommandFailure(result: RunResult, message: string): void {
  expect(result.success).toBe(false);
  if (result.success) {
    throw new Error("Expected command to fail");
  }
  expect(result.error.message).toContain(message);
}

async function importMainCommandForCurrentCwd(): Promise<AnyCommand> {
  vi.resetModules();
  const module = await import("./main");
  return module.mainCommand;
}

describe("skills command", () => {
  test("uses politty skill management subcommands without legacy aliases", async () => {
    const skillsCommand = await resolveCommand(expectDefined(mainCommand.subCommands.skills));
    const skillSubCommands = expectDefined(skillsCommand.subCommands);
    const addCommand = await resolveCommand(expectDefined(skillSubCommands.add));
    const removeCommand = await resolveCommand(expectDefined(skillSubCommands.remove));

    expect(Object.keys(skillSubCommands).toSorted()).toEqual(["add", "list", "remove", "sync"]);
    expect(skillsCommand.defaultSubCommand).toBe("add");
    expect(addCommand.aliases).toBeUndefined();
    expect(removeCommand.aliases).toBeUndefined();
    expect(
      extractFields(expectDefined(addCommand.args)).fields.map((field) => field.name),
    ).not.toEqual(expect.arrayContaining(["agent", "yes"]));
  });

  test("does not shadow inherited global flags with local defaults", async () => {
    const skillsCommand = await resolveCommand(expectDefined(mainCommand.subCommands.skills));
    const skillSubCommands = expectDefined(skillsCommand.subCommands);
    const addCommand = await resolveCommand(expectDefined(skillSubCommands.add));
    const listCommand = await resolveCommand(expectDefined(skillSubCommands.list));

    expect(
      extractFields(expectDefined(addCommand.args)).fields.map((field) => field.name),
    ).not.toContain("verbose");
    expect(
      extractFields(expectDefined(listCommand.args)).fields.map((field) => field.name),
    ).not.toContain("json");

    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const result = await runCommand(mainCommand, ["--json", "skills", "list"], {
        globalArgs: testGlobalArgs,
        captureLogs: true,
      });

      expect(result.success).toBe(true);
      expect(consoleLog).toHaveBeenCalledWith(expect.stringContaining('"name":"tailor"'));
    } finally {
      consoleLog.mockRestore();
      logger.jsonMode = false;
    }
  });

  test("rejects removed legacy forms before side effects", async () => {
    using tmp = tempCwd("tailor-skills-command-");
    writeFileSync(join(tmp.dir, "package.json"), "{}\n");
    const cwdMainCommand = await importMainCommandForCurrentCwd();

    const installResult = await runCommand(cwdMainCommand, ["skills", "install"], {
      globalArgs: testGlobalArgs,
      captureLogs: true,
    });
    expectCommandFailure(installResult, "Unknown subcommand");
    expect(existsSync(join(tmp.dir, ".agents/skills/tailor"))).toBe(false);

    const agentResult = await runCommand(cwdMainCommand, ["skills", "add", "--agent", "codex"], {
      globalArgs: testGlobalArgs,
      captureLogs: true,
    });
    expectCommandFailure(agentResult, "Unknown flags: agent");
    expect(existsSync(join(tmp.dir, ".agents/skills/tailor"))).toBe(false);
  });

  test("rejects unknown skill flags before side effects", async () => {
    using tmp = tempCwd("tailor-skills-command-");
    writeFileSync(join(tmp.dir, "package.json"), "{}\n");
    const cwdMainCommand = await importMainCommandForCurrentCwd();

    const addResult = await runCommand(cwdMainCommand, ["skills", "add", "--agnt", "codex"], {
      globalArgs: testGlobalArgs,
      captureLogs: true,
    });

    expectCommandFailure(addResult, "Unknown flags: agnt");
    expect(existsSync(join(tmp.dir, ".agents/skills/tailor"))).toBe(false);

    const installResult = await runCommand(cwdMainCommand, ["skills", "add"], {
      globalArgs: testGlobalArgs,
      captureLogs: true,
    });
    expect(installResult.success).toBe(true);

    const removeResult = await runCommand(cwdMainCommand, ["skills", "remove", "--nam", "nope"], {
      globalArgs: testGlobalArgs,
      captureLogs: true,
    });
    expectCommandFailure(removeResult, "Unknown flags: nam");
    expect(existsSync(join(tmp.dir, ".agents/skills/tailor"))).toBe(true);

    const syncResult = await runCommand(cwdMainCommand, ["skills", "sync", "--exlude", "tailor"], {
      globalArgs: testGlobalArgs,
      captureLogs: true,
    });
    expectCommandFailure(syncResult, "Unknown flags: exlude");
    expect(existsSync(join(tmp.dir, ".agents/skills/tailor"))).toBe(true);
  });

  test("propagates default install failures from the skills command", async () => {
    using tmp = tempCwd("tailor-skills-command-");
    writeFileSync(join(tmp.dir, "package.json"), "{}\n");
    const cwdMainCommand = await importMainCommandForCurrentCwd();
    mkdirSync(join(tmp.dir, ".agents/skills/tailor"), { recursive: true });
    writeFileSync(
      join(tmp.dir, ".agents/skills/tailor/SKILL.md"),
      "---\nname: tailor\ndescription: manual\n---\n# Manual\n",
    );

    const result = await runCommand(cwdMainCommand, ["skills"], {
      globalArgs: testGlobalArgs,
      captureLogs: true,
    });

    expect(result.success).toBe(false);
    expectCommandFailure(result, 'Refusing to install "tailor"');
  });

  test("removes installed Tailor skills", async () => {
    using tmp = tempCwd("tailor-skills-command-");
    writeFileSync(join(tmp.dir, "package.json"), "{}\n");
    const cwdMainCommand = await importMainCommandForCurrentCwd();

    const addResult = await runCommand(cwdMainCommand, ["skills", "add"], {
      globalArgs: testGlobalArgs,
      captureLogs: true,
    });
    expect(addResult.success).toBe(true);
    expect(existsSync(join(tmp.dir, ".agents/skills/tailor/SKILL.md"))).toBe(true);

    const removeResult = await runCommand(cwdMainCommand, ["skills", "remove"], {
      globalArgs: testGlobalArgs,
      captureLogs: true,
    });
    expect(removeResult.success).toBe(true);
    expect(existsSync(join(tmp.dir, ".agents/skills/tailor"))).toBe(false);
  });
});

describe("agent instructions", () => {
  const BLOCK_ONLY = upsertAgentsMdBlock("") ?? "";

  function setup(files: Record<string, string> = {}, rootMarker = "package.json") {
    const tmp = tempCwd("tailor-skills-agents-md-");
    for (const [name, content] of Object.entries({ [rootMarker]: "{}\n", ...files })) {
      mkdirSync(dirname(join(tmp.dir, name)), { recursive: true });
      writeFileSync(join(tmp.dir, name), content);
    }
    const agentsMd = join(tmp.dir, "AGENTS.md");
    async function runSkills(...args: string[]): Promise<RunResult> {
      const command = await importMainCommandForCurrentCwd();
      return await runCommand(command, ["skills", ...args], {
        globalArgs: testGlobalArgs,
        captureLogs: true,
      });
    }
    return {
      dir: tmp.dir,
      agentsMd,
      read: () => readFileSync(agentsMd, "utf-8"),
      runSkills,
      [Symbol.dispose]: () => tmp[Symbol.dispose](),
    };
  }

  test.each([[["add"]], [["sync"]], [[]]])("skills %s creates it with the block", async (args) => {
    using project = setup();

    const result = await project.runSkills(...args);

    expect(result.success).toBe(true);
    expect(project.read()).toBe(BLOCK_ONLY);
  });

  test("skills sync keeps the text of an existing file and updates it once", async () => {
    using project = setup({ "AGENTS.md": "# Mine\n" });

    await project.runSkills("sync");
    expect(project.read()).toBe(`# Mine\n\n${BLOCK_ONLY}`);

    utimesSync(project.agentsMd, 0, 0);
    await project.runSkills("sync");
    expect(statSync(project.agentsMd).mtimeMs).toBe(0);
  });

  test.each(["package.json", ".git"])(
    "skills add writes to the nearest ancestor that holds %s",
    async (marker) => {
      using project = setup({ "CLAUDE.md": "# Mine\n" }, marker);
      const child = join(project.dir, "src");
      mkdirSync(child);
      process.chdir(child);

      const result = await project.runSkills("add");

      expect(result.success).toBe(true);
      expect(project.read()).toBe(BLOCK_ONLY);
      expect(existsSync(join(child, "AGENTS.md"))).toBe(false);
      expect(readFileSync(join(project.dir, "CLAUDE.md"), "utf-8")).toContain(BLOCK_ONLY);
    },
  );

  test("skills remove drops the block and the file when nothing else is left", async () => {
    using project = setup();
    await project.runSkills("add");
    expect(existsSync(project.agentsMd)).toBe(true);

    await project.runSkills("remove");
    expect(existsSync(project.agentsMd)).toBe(false);

    writeFileSync(project.agentsMd, "# Mine\n");
    await project.runSkills("add");
    await project.runSkills("remove");
    expect(project.read()).toBe("# Mine\n");
  });

  test("reports each changed file", async () => {
    using project = setup({ "CLAUDE.md": "# Mine\n" });
    async function reported(...args: string[]) {
      using stderr = captureStderr();
      await project.runSkills(...args);
      return stripVTControlCharacters(stderr.output).match(/(?:Created|Updated|Removed) \S+\.md/g);
    }

    expect(await reported("add")).toEqual(["Created AGENTS.md", "Updated CLAUDE.md"]);
    expect(await reported("remove")).toEqual(["Removed AGENTS.md", "Updated CLAUDE.md"]);
  });

  test("skills remove leaves a scaffolded file when the skill was not installed", async () => {
    using project = setup({ "AGENTS.md": BLOCK_ONLY });

    const result = await project.runSkills("remove");

    expect(result.success).toBe(true);
    expect(project.read()).toBe(BLOCK_ONLY);
  });

  test("skills remove leaves it when another skill is named", async () => {
    using project = setup();
    await project.runSkills("add");

    const result = await project.runSkills("remove", "nope");

    expect(result.success).toBe(true);
    expect(project.read()).toBe(BLOCK_ONLY);
  });

  test("skills sync --exclude leaves it when the skill is not installed", async () => {
    using project = setup({ "AGENTS.md": "# Mine\n" });

    await project.runSkills("sync", "--exclude", "tailor");

    expect(project.read()).toBe("# Mine\n");
  });

  test.each(["CLAUDE.md", ".claude/CLAUDE.md"])(
    "skills add writes the block to an existing %s and skills remove drops it",
    async (claudeMd) => {
      using project = setup({ [claudeMd]: "# Mine\n" });
      const readClaude = () => readFileSync(join(project.dir, claudeMd), "utf-8");

      await project.runSkills("add");
      expect(readClaude()).toBe(`# Mine\n\n${BLOCK_ONLY}`);
      expect(project.read()).toBe(BLOCK_ONLY);

      await project.runSkills("remove");
      expect(readClaude()).toBe("# Mine\n");
      expect(existsSync(project.agentsMd)).toBe(false);
    },
  );

  test.each([
    ["CLAUDE.md", "@AGENTS.md"],
    ["CLAUDE.md", "See @./AGENTS.md"],
    [".claude/CLAUDE.md", "@../AGENTS.md"],
  ])("skills sync keeps the block out of a %s with %s", async (claudeMd, line) => {
    using project = setup({ [claudeMd]: `${line}\n\n${BLOCK_ONLY}` });

    await project.runSkills("sync");

    expect(readFileSync(join(project.dir, claudeMd), "utf-8")).toBe(`${line}\n`);
    expect(project.read()).toBe(BLOCK_ONLY);
  });

  test("skills add creates no CLAUDE.md and leaves CLAUDE.local.md as it is", async () => {
    using project = setup({ "CLAUDE.local.md": "# Mine\n" });

    await project.runSkills("add");

    expect(existsSync(join(project.dir, "CLAUDE.md"))).toBe(false);
    expect(readFileSync(join(project.dir, "CLAUDE.local.md"), "utf-8")).toBe("# Mine\n");
  });

  test("keeps one block when both CLAUDE.md files exist and removes it from either", async () => {
    using project = setup({ ".claude/CLAUDE.md": "# Nested\n" });
    const read = (name: string) => readFileSync(join(project.dir, name), "utf-8");
    await project.runSkills("add");
    expect(read(".claude/CLAUDE.md")).toContain(BLOCK_ONLY);

    writeFileSync(join(project.dir, "CLAUDE.md"), "# Root\n");
    await project.runSkills("sync");
    expect(read("CLAUDE.md")).toContain(BLOCK_ONLY);
    expect(read(".claude/CLAUDE.md")).toBe("# Nested\n");

    writeFileSync(join(project.dir, ".claude/CLAUDE.md"), `# Nested\n\n${BLOCK_ONLY}`);
    await project.runSkills("remove");
    expect(read("CLAUDE.md")).toBe("# Root\n");
    expect(read(".claude/CLAUDE.md")).toBe("# Nested\n");
  });

  test.each<Record<"files" | "links", Record<string, string>>>([
    { files: { ".claude/CLAUDE.md": "# Mine\n" }, links: { "CLAUDE.md": ".claude/CLAUDE.md" } },
    { files: { "CLAUDE.md": "# Mine\n" }, links: { ".claude/CLAUDE.md": "../CLAUDE.md" } },
    {
      files: { "AGENTS.md": "# Mine\n", "CLAUDE.md": "@AGENTS.md\n" },
      links: { ".claude/CLAUDE.md": "../AGENTS.md" },
    },
    {
      files: { "AGENTS.md": "# Mine\n", ".claude/CLAUDE.md": "# Nested\n" },
      links: { "CLAUDE.md": "AGENTS.md" },
    },
  ])("edits a file once when $links links to it", async ({ files, links }) => {
    using project = setup(files);
    for (const [name, target] of Object.entries(links)) {
      mkdirSync(dirname(join(project.dir, name)), { recursive: true });
      symlinkSync(target, join(project.dir, name));
    }
    const paths = [...Object.keys(files), ...Object.keys(links)];
    const read = () => paths.map((name) => readFileSync(join(project.dir, name), "utf-8"));
    const original = read();

    await project.runSkills("add");
    const installed = read();
    expect(installed.filter((content) => content.includes(BLOCK_ONLY))).toHaveLength(2);
    expect(project.read()).toContain(BLOCK_ONLY);

    await project.runSkills("sync");
    expect(read()).toEqual(installed);

    await project.runSkills("remove");
    expect(read()).toEqual(original);
  });

  test("reports one change for a CLAUDE.md that links to AGENTS.md", async () => {
    using project = setup({ "AGENTS.md": "# Mine\n" });
    symlinkSync("AGENTS.md", join(project.dir, "CLAUDE.md"));
    using stderr = captureStderr();

    await project.runSkills("add");

    expect(stripVTControlCharacters(stderr.output).match(/Updated \S+\.md/g)).toEqual([
      "Updated AGENTS.md",
    ]);
  });

  test.each(["add", "sync"])(
    "skills %s stops on broken markers before installing",
    async (command) => {
      const broken = "<!-- tailor-sdk:start -->\nMine\n";
      using project = setup({ "AGENTS.md": broken });

      const result = await project.runSkills(command);

      expectCommandFailure(result, "must hold one");
      expect(result).toMatchObject({
        error: { code: "AGENT_INSTRUCTIONS_INVALID", context: { file: project.agentsMd } },
      });
      expect(project.read()).toBe(broken);
      expect(existsSync(join(project.dir, ".agents/skills/tailor"))).toBe(false);
    },
  );

  test("skills remove stops on broken markers before removing, and a rerun finishes", async () => {
    using project = setup({ "CLAUDE.md": "# Mine\n" });
    await project.runSkills("add");
    writeFileSync(project.agentsMd, "<!-- tailor-sdk:start -->\nMine\n");

    const result = await project.runSkills("remove");

    expectCommandFailure(result, "must hold one");
    expect(existsSync(join(project.dir, ".agents/skills/tailor"))).toBe(true);

    writeFileSync(project.agentsMd, "Mine\n");
    await project.runSkills("remove");
    expect(readFileSync(join(project.dir, "CLAUDE.md"), "utf-8")).toBe("# Mine\n");
    expect(project.read()).toBe("Mine\n");
  });
});
