import * as fs from "node:fs";
import { arg, isLazyCommand, type AnyCommand, type SubCommandValue } from "@politty/zod";
import { readInstalledOwnership } from "@politty/zod/skill";
import { removeAgentsMdBlock, upsertAgentsMdBlock } from "@tailor-platform/shared/agents-md";
import * as path from "pathe";
import { z } from "zod";
import { defineAppCommand } from "#/cli/shared/command";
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

const MALFORMED =
  "must hold one `<!-- tailor-sdk:start -->` followed by one `<!-- tailor-sdk:end -->`";
const MALFORMED_FIX = "Keep one pair of markers, or delete the markers and the text between them";

interface PlannedEdit {
  file: string;
  exists: boolean;
  content: string;
  /** Undefined when the file's markers are malformed. */
  edited: string | undefined;
}

function planEdit(file: string, edit: (content: string) => string | undefined): PlannedEdit {
  const exists = fs.existsSync(file);
  const content = exists ? fs.readFileSync(file, "utf-8") : "";
  return { file, exists, content, edited: edit(content) };
}

function applyEdits(edits: PlannedEdit[]): void {
  const malformed = edits.find(({ edited }) => edited === undefined);
  if (malformed) {
    throw locatedCLIError(
      { file: malformed.file },
      {
        code: "AGENT_INSTRUCTIONS_INVALID",
        message: `The file ${MALFORMED}.`,
        suggestion: `${MALFORMED_FIX}, then rerun the command.`,
      },
    );
  }
  for (const { file, exists, content, edited } of edits) {
    if (edited === undefined || edited === content) continue;
    const shown = path.relative(process.cwd(), file);
    if (edited === "") {
      fs.rmSync(file);
      logger.success(`Removed ${shown}`);
      continue;
    }
    fs.writeFileSync(file, edited);
    logger.success(`${exists ? "Updated" : "Created"} ${shown}`);
  }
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

function planInstall(root: string): PlannedEdit[] {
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

function planRemoval(root: string): PlannedEdit[] {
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

function remindOfBlock(root: string): void {
  const edits = planInstall(root);
  const malformed = edits.find(({ edited }) => edited === undefined);
  if (malformed) {
    logger.warn(
      `${path.relative(process.cwd(), malformed.file)} ${MALFORMED}. ${MALFORMED_FIX}, then run \`tailor skills agents\`.`,
    );
  } else if (edits.some(({ content, edited }) => edited !== content)) {
    logger.info(
      "Run `tailor skills agents` to point AGENTS.md and an existing CLAUDE.md at the docs of the installed SDK.",
    );
  }
}

const agentsArgs = z.strictObject({
  remove: arg(z.boolean().default(false), {
    description: "Remove the block from AGENTS.md and CLAUDE.md instead",
  }),
});

/**
 * Add `agents`, which writes the block that points coding agents at the installed SDK's docs, to the `skills` command,
 * and have `add` and `sync` name it when it would change a file.
 * @param skills - The `skills` command of `withSkillCommand`
 * @param root - Directory the skills are installed to
 * @param stamp - Ownership stamp of the installed skill
 * @returns The command with `agents`
 */
export function withAgentsCommand(skills: AnyCommand, root: string, stamp: string): AnyCommand {
  const remind = async (run: () => unknown) => {
    await run();
    if (readInstalledOwnership("tailor", root) === stamp) remindOfBlock(root);
  };
  const { subCommands } = skills;
  return {
    ...skills,
    subCommands: {
      ...subCommands,
      add: wrapRun(subCommands?.add, remind),
      sync: wrapRun(subCommands?.sync, remind),
      agents: defineAppCommand({
        name: "agents",
        description:
          "Write or remove the block that points AGENTS.md and an existing CLAUDE.md at the docs of the installed SDK.",
        args: agentsArgs,
        run: (args) => applyEdits(args.remove ? planRemoval(root) : planInstall(root)),
      }),
    },
  };
}
