import * as fs from "node:fs";
import { isLazyCommand, type AnyCommand, type SubCommandValue } from "@politty/zod";
import { readInstalledOwnership } from "@politty/zod/skill";
import { removeAgentsMdBlock, upsertAgentsMdBlock } from "@tailor-platform/shared/agents-md";
import * as path from "pathe";
import { CLIError, internalError } from "#/cli/shared/errors";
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

function editInstructions(file: string, edit: Edit): void {
  const shown = path.relative(process.cwd(), file);
  const exists = fs.existsSync(file);
  const content = exists ? fs.readFileSync(file, "utf-8") : "";
  const edited = edit(content);
  if (edited === undefined) {
    throw CLIError({
      code: "AGENT_INSTRUCTIONS_INVALID",
      message: `${shown} must hold one \`<!-- tailor-sdk:start -->\` followed by one \`<!-- tailor-sdk:end -->\`.`,
      suggestion: "Delete the markers and rerun the command.",
    });
  }
  if (edited === content) return;
  if (edited === "") {
    fs.rmSync(file);
    logger.success(`Removed ${shown}`);
    return;
  }
  fs.writeFileSync(file, edited);
  logger.success(`${exists ? "Updated" : "Created"} ${shown}`);
}

function existingClaudeMd(root: string): string | undefined {
  return ["CLAUDE.md", ".claude/CLAUDE.md"]
    .map((name) => path.join(root, name))
    .find((file) => fs.existsSync(file));
}

function installBlock(root: string): void {
  const agentsMd = path.join(root, "AGENTS.md");
  editInstructions(agentsMd, upsertAgentsMdBlock);
  // Claude Code reads AGENTS.md only when there is no CLAUDE.md.
  const claudeMd = existingClaudeMd(root);
  if (claudeMd === undefined) return;
  const imported = path.relative(path.dirname(claudeMd), agentsMd);
  editInstructions(claudeMd, (content) =>
    content.split(/\s+/).some((word) => word === `@${imported}` || word === `@./${imported}`)
      ? removeAgentsMdBlock(content)
      : upsertAgentsMdBlock(content),
  );
}

function removeBlock(root: string): void {
  for (const file of [path.join(root, "AGENTS.md"), existingClaudeMd(root)]) {
    if (file !== undefined) editInstructions(file, removeAgentsMdBlock);
  }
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
    await run();
    if (isInstalled()) installBlock(root);
  };
  const { subCommands } = skills;
  return {
    ...skills,
    subCommands: {
      ...subCommands,
      add: wrapRun(subCommands?.add, install),
      sync: wrapRun(subCommands?.sync, install),
      remove: wrapRun(subCommands?.remove, async (run) => {
        const wasInstalled = isInstalled();
        await run();
        if (wasInstalled && !isInstalled()) removeBlock(root);
      }),
    },
  };
}
