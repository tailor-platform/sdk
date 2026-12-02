import * as fs from "node:fs";
import { isLazyCommand, type AnyCommand, type SubCommandValue } from "@politty/zod";
import { readInstalledOwnership } from "@politty/zod/skill";
import { removeAgentsMdBlock, upsertAgentsMdBlock } from "@tailor-platform/shared/agents-md";
import * as path from "pathe";
import { internalError, locatedCLIError } from "#/cli/shared/errors";
import { logger } from "#/cli/shared/logger";

/**
 * Find the directory `skills` commands install to, by the same rule as politty's default.
 * @param start - Directory to search from
 * @returns The nearest ancestor holding `.git` or `package.json`, or `start`
 */
export function findSkillsRoot(start: string): string {
  for (let dir = start; ; dir = path.dirname(dir)) {
    if ([".git", "package.json"].some((name) => fs.existsSync(path.join(dir, name)))) return dir;
    if (path.dirname(dir) === dir) return start;
  }
}

type Edit = (content: string) => string | undefined;

function planEdit(file: string, edit: Edit): () => void {
  const shown = path.relative(process.cwd(), file);
  const exists = fs.existsSync(file);
  const content = exists ? fs.readFileSync(file, "utf-8") : "";
  const edited = edit(content);
  if (edited === undefined) {
    throw locatedCLIError(
      { file },
      {
        code: "AGENT_INSTRUCTIONS_INVALID",
        message:
          "The file must hold one `<!-- tailor-sdk:start -->` followed by one `<!-- tailor-sdk:end -->`.",
        suggestion:
          "Keep one pair of markers, or delete the markers and the text between them, then rerun the command.",
      },
    );
  }
  return () => {
    if (edited === content) return;
    if (edited === "") {
      fs.rmSync(file);
      logger.success(`Removed ${shown}`);
      return;
    }
    fs.writeFileSync(file, edited);
    logger.success(`${exists ? "Updated" : "Created"} ${shown}`);
  };
}

function instructionFiles(root: string) {
  const agentsMd = path.join(root, "AGENTS.md");
  const claudeMds = ["CLAUDE.md", ".claude/CLAUDE.md"]
    .map((name) => path.join(root, name))
    .filter((file) => fs.existsSync(file))
    .map((file, index) => ({ file, holdsBlock: index === 0 }));
  // One file may have several names through symlinks.
  const seen = new Set(fs.existsSync(agentsMd) ? [fs.realpathSync(agentsMd)] : []);
  return {
    agentsMd,
    claudeMds: claudeMds.filter(({ file }) => {
      const target = fs.realpathSync(file);
      return !seen.has(target) && seen.add(target);
    }),
  };
}

function planInstall(root: string): (() => void)[] {
  const { agentsMd, claudeMds } = instructionFiles(root);
  // Claude Code reads AGENTS.md only when there is no CLAUDE.md.
  return [
    planEdit(agentsMd, upsertAgentsMdBlock),
    ...claudeMds.map(({ file, holdsBlock }) => {
      const imported = path.relative(path.dirname(file), agentsMd);
      return planEdit(file, (content) =>
        holdsBlock &&
        !content.split(/\s+/).some((word) => [`@${imported}`, `@./${imported}`].includes(word))
          ? upsertAgentsMdBlock(content)
          : removeAgentsMdBlock(content),
      );
    }),
  ];
}

function planRemoval(root: string): (() => void)[] {
  const { agentsMd, claudeMds } = instructionFiles(root);
  return [agentsMd, ...claudeMds.map(({ file }) => file)].map((file) =>
    planEdit(file, removeAgentsMdBlock),
  );
}

function wrapRun(
  command: SubCommandValue | undefined,
  around: (run: () => unknown) => Promise<void>,
): AnyCommand {
  if (
    command === undefined ||
    typeof command === "function" ||
    isLazyCommand(command) ||
    command.run === undefined
  ) {
    throw internalError("a skills subcommand has no run function");
  }
  const { run } = command;
  return { ...command, run: (args) => around(() => run(args)) };
}

/**
 * Keep the block in AGENTS.md and an existing CLAUDE.md in step with the installed skill after `add`, `sync`, and `remove`.
 * @param skills - The `skills` command of `withSkillCommand`
 * @param root - Directory the skills are installed to
 * @param stamp - Ownership stamp of the installed skill
 * @returns The command with the block handling
 */
export function withAgentsMdBlock(skills: AnyCommand, root: string, stamp: string): AnyCommand {
  const isInstalled = () => readInstalledOwnership("tailor", root) === stamp;
  const install = async (run: () => unknown) => {
    const edits = planInstall(root);
    await run();
    if (isInstalled()) for (const apply of edits) apply();
  };
  const { subCommands } = skills;
  return {
    ...skills,
    subCommands: {
      ...subCommands,
      add: wrapRun(subCommands?.add, install),
      sync: wrapRun(subCommands?.sync, install),
      remove: wrapRun(subCommands?.remove, async (run) => {
        const edits = isInstalled() ? planRemoval(root) : [];
        await run();
        if (!isInstalled()) for (const apply of edits) apply();
      }),
    },
  };
}
