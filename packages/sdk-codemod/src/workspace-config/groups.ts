import * as path from "pathe";
import {
  CONDITIONAL_FORMS,
  type ConfigModule,
  type ConfigScan,
  type PossibleOwner,
  type ServiceRef,
} from "./config-module";
import type { ProjectFiles } from "../types";
import type { Lock } from "./lock";
import type { ModuleCache, Report } from "./project";

/** Configs that deploy to one workspace, and what keeps them from being converted together. */
export type ConfigGroup = {
  members: ConfigModule[];
  /** What keeps the group from being converted, reported on the config it concerns. */
  blockers: Report[];
};

const DEPLOY_COMMAND =
  /(?:^|[\s;&|("'])(?:(?:npx|bunx|pnpm(?:\s+exec)?|yarn)\s+)?(?:[^\s;&|("'=]*\/)?tailor\s+deploy\b([^;&|]*)/gu;
const CONFIG_OPTION = /(?:^|\s)(?:-c|--config)(?:=|\s+)(["']?)([^\s"');&|]+)\1/gu;
const CONFIG_PATH_ENV = /\bTAILOR_CONFIG_PATH\s*[:=]\s*(["']?)([^\s"'#;&|]+)\1/gu;
const CHANGE_DIRECTORY = /(?:^|[\s;&|("'])cd(?:\s+([^;&|]*?))?\s*(?=[;&|])/gu;
/** A `cd` target relative to the current directory, with no variable or command output in it. */
const STATIC_DIRECTORY =
  /^(?!\\?["']?(?:[-~/]|[A-Za-z]:))(?:(\\?["'])([^"'$`%]+)\1|([^\s"'$`%]+))$/u;
const WORKSPACE_DIRECTORY =
  /^(\\?["']|)(?:\$GITHUB_WORKSPACE|\$\{GITHUB_WORKSPACE\}|\$\{\{\s*github\.workspace\s*\}\})\/?\1$/u;
const REDIRECTION = /(?:(?:^|\s+)\d)?\s*>.*$/su;
/** The start of one of `CONDITIONAL_FORMS`. */
const CONDITIONAL_START =
  /(?:^|[;&|({"']|\b(?:then|do|else|run:))\s*(?:if|case|for|while|until|function)\s|(?<!<)<<(?!<)|\|\||\{[\s;]|\\\r?\n|&&\s*;|(?:\]|\btest\s[^;&|]*)\s*&&(?:[^;]*[\s&])?cd\s(?=[^;]*;)/u;
/** A branch or loop with no `cd` in it. */
const CLOSED_BLOCK =
  /\b(?:if|case|for|while|until)\s(?:(?!\b(?:cd|if|case|for|while|until)\s)[^])*?[\s;](?:fi|esac|done)\b/gu;
const FUNCTION_NAME = /[\w-]+\s*\(\s*\)/gu;
const WORKFLOW_EXPRESSION = /\$\{\{[^]*?\}\}/gu;
const SUBSHELL = /\([^()]*\)/gu;
const QUOTED = /(\\?["'])[^]*?(?<!\\)\1/gu;
/** A line, joined with the lines a trailing `\` continues it onto. */
const SHELL_LINE = /^(?:.*\\\r?\n)*.*$/gmu;
/** A comment, with what precedes it on its line. */
const SHELL_COMMENT = /^((?:(?:[^"'#]|"[^"]*"|'[^']*'|(?<=\S)#)*\s)?)#[^]*$/u;
const RUN_KEY = /^(\s*(?:-\s+)?)run:[ \t]*(.*)/u;
/** A `run:` value YAML reads with `''` as one quote, which the same-length `\'` stands for. */
const SINGLE_QUOTED_RUN = /^\s*(?:-\s+)?run:[ \t]*'/u;

/** A use of config paths in a script or workflow, with where it is. */
type ConfigPathUse = {
  /** Project-relative path of the file that names the configs. */
  file: string;
  /** One-based line. */
  line: number;
  excerpt: string;
  /** Project-relative paths the use names. */
  paths: string[];
  /** Whether the configs are deployed together by it. */
  deploysTogether: boolean;
};

/** A use of config paths after a `cd` the codemod cannot read. */
type UnresolvedConfigPathUse = Omit<ConfigPathUse, "paths"> & {
  /** The project-relative paths it names in each directory of the project that holds them all. */
  candidates: string[][];
};

/** Where the scripts and workflows of a project name config paths. */
export type ConfigPathUses = { resolved: ConfigPathUse[]; unresolved: UnresolvedConfigPathUse[] };

/** Where a command starts. */
type CommandStart = {
  /** Project-relative directory. */
  directory: string;
  /** Whether that is the repository root, which `$GITHUB_WORKSPACE` names. */
  isRepositoryRoot: boolean;
};

/** Config paths as a command names them, relative to a directory, or to null when it cannot be read. */
type NamedPaths = Omit<ConfigPathUse, "paths"> & { value: string; directory: string | null };

function lineAt(source: string, index: number): { line: number; excerpt: string } {
  const start = source.lastIndexOf("\n", index - 1) + 1;
  const end = source.indexOf("\n", index);
  return {
    line: source.slice(0, index).split("\n").length,
    excerpt: source.slice(start, end === -1 ? undefined : end).trim(),
  };
}

/**
 * Make each `run:` value of a workflow read as one command line at the same indices: replace the
 * line breaks YAML folds with spaces and those it keeps with `;`, and the comments of a `|` block
 * with spaces.
 * @param source - The workflow's contents
 * @returns The contents with those line breaks and comments replaced
 */
function joinRunValues(source: string): string {
  const lines = source.split("\n");
  const indent = (line: string) => line.search(/\S/u);
  const separators = new Map<number, string>();
  for (let index = 0; index < lines.length; index += 1) {
    const key = RUN_KEY.exec(lines[index]!);
    if (!key) continue;
    const inValue = (line: string) => indent(line) === -1 || indent(line) > key[1]!.length;
    let end = index + 1;
    while (end < lines.length && inValue(lines[end]!)) end += 1;
    if (key[2]!.startsWith("|")) {
      for (let line = index + 1; line < end; line += 1) {
        lines[line] = lines[line]!.replace(
          SHELL_COMMENT,
          (text, before: string) => before + " ".repeat(text.length - before.length),
        );
        if (line + 1 < end && !/\\\r?$/u.test(lines[line]!)) separators.set(line, ";");
      }
      index = end - 1;
      continue;
    }
    const block = key[2]!.startsWith(">");
    const start = block ? index + 1 : index;
    const contentIndent = indent(lines.slice(start, end).find((line) => indent(line) !== -1) ?? "");
    // YAML keeps the line breaks around blank lines and, in a `>` block, around more-indented
    // ones; a comment ends a plain value.
    const folds = (line: string) => (block ? indent(line) === contentIndent : indent(line) !== -1);
    for (let line = start; line + 1 < end; line += 1) {
      if (!block && /^\s*#/u.test(lines[line + 1]!)) break;
      if (folds(lines[line]!) && folds(lines[line + 1]!)) separators.set(line, " ");
      else if (!/\\\r?$/u.test(lines[line]!)) separators.set(line, ";");
    }
    index = end - 1;
  }
  return lines
    .map((line, index) => {
      const separator = separators.get(index);
      return separator ? `${line.replace(/\r$/u, " ")}${separator}` : `${line}\n`;
    })
    .join("")
    .slice(0, -1);
}

function splitPaths(value: string, baseDir: string): string[] {
  return value
    .split(",")
    .filter((entry) => entry !== "")
    .map((entry) => path.normalize(path.join(baseDir, entry)));
}

function withoutSubshells(command: string): string {
  const outer = command.replaceAll(SUBSHELL, "");
  return outer === command ? command : withoutSubshells(outer);
}

/**
 * The directory a command line is in at an offset, after the `cd` commands before it. A `cd` in a
 * subshell or quoted string that ends before the offset does not count.
 * @param command - The command line
 * @param index - Offset in it
 * @param start - Where it starts
 * @returns The project-relative directory, or null after a `cd` whose target cannot be read or
 * that may not run
 */
function directoryAt(command: string, index: number, start: CommandStart): string | null {
  const before = withoutSubshells(
    command.slice(0, index).replaceAll(FUNCTION_NAME, " function "),
  ).replaceAll(QUOTED, (quoted) => (/cd\s/u.test(quoted) ? "" : quoted));
  let current: string | null = start.directory;
  let previous: string | null = null;
  const targetOf = (change: string): string | null => {
    if (change === "-") return previous;
    if (WORKSPACE_DIRECTORY.test(change)) return start.isRepositoryRoot ? start.directory : null;
    const target = STATIC_DIRECTORY.exec(change);
    return target && current !== null ? path.join(current, target[2] ?? target[3]!) : null;
  };
  const conditional = before
    .replaceAll(WORKFLOW_EXPRESSION, (expression) => " ".repeat(expression.length))
    .replaceAll(QUOTED, (quoted) => " ".repeat(quoted.length))
    .replaceAll(CLOSED_BLOCK, (block) => " ".repeat(block.length))
    .search(CONDITIONAL_START);
  for (const change of before.matchAll(CHANGE_DIRECTORY)) {
    if (conditional !== -1 && conditional < change.index) return null;
    [current, previous] = [targetOf((change[1] ?? "").replace(REDIRECTION, "")), current];
  }
  return current;
}

/**
 * The paths a command may name after a `cd` the codemod cannot read.
 * @param project - The project
 * @param value - The comma-separated paths, as written
 * @returns The project-relative paths in each directory of the project that holds them all
 */
function candidatePaths(project: ProjectFiles, value: string): string[][] {
  const directories = new Set(["."]);
  for (const file of project.paths) {
    for (let dir = path.dirname(file); !directories.has(dir); dir = path.dirname(dir)) {
      directories.add(dir);
    }
  }
  const named = [...directories].map((directory) => splitPaths(value, directory));
  return [...new Map(named.map((paths) => [paths.join(), paths])).values()].filter((paths) =>
    paths.every((entry) => project.exists(entry)),
  );
}

/**
 * The `-c`/`--config` options of the `tailor` commands in a command line.
 * @param file - Project-relative path of the file that holds the command line
 * @param source - The file's contents
 * @param command - The command line
 * @param command.text - Its text
 * @param command.start - Where it starts in `source`
 * @param start - Where the command starts
 * @returns Each option, located at its own line
 */
function configOptionUses(
  file: string,
  source: string,
  command: { text: string; start: number },
  start: CommandStart,
): NamedPaths[] {
  const deploys = [...command.text.matchAll(DEPLOY_COMMAND)];
  return [...command.text.matchAll(CONFIG_OPTION)].map((option) => ({
    file,
    ...lineAt(source, command.start + option.index + option[0].search(/\S/u)),
    value: option[2]!,
    directory: directoryAt(command.text, option.index, start),
    deploysTogether: deploys.some(
      (match) => match.index < option.index && option.index < match.index + match[0].length,
    ),
  }));
}

/**
 * Find the scripts and workflows that name config paths: `-c`/`--config` in package.json scripts
 * and workflow steps, and `TAILOR_CONFIG_PATH` in package.json scripts, workflows, and `.env` files.
 * @param cache - Module cache of the project
 * @returns The uses, those after a `cd` the codemod cannot read apart
 */
export function findConfigPathUses(cache: ModuleCache): ConfigPathUses {
  const uses: NamedPaths[] = [];
  for (const file of cache.project.paths) {
    const name = path.basename(file);
    if (name === "package.json") {
      const source = cache.project.read(file) ?? "";
      const directory = path.dirname(file);
      const start = {
        directory,
        isRepositoryRoot: cache.project.exists(path.join(directory, ".git")),
      };
      for (const command of source.matchAll(/"(?:[^"\\]|\\.)*"/gu)) {
        const text = command[0].slice(1, -1).replaceAll(/\\(["\\])/gu, "$1");
        if (!/\btailor\b/u.test(text)) continue;
        uses.push(...configOptionUses(file, source, { text, start: command.index + 1 }, start));
        const deploys = text.search(DEPLOY_COMMAND) !== -1;
        for (const match of text.matchAll(CONFIG_PATH_ENV)) {
          uses.push({
            file,
            ...lineAt(source, command.index),
            value: match[2]!,
            directory: directoryAt(text, match.index, start),
            deploysTogether: deploys,
          });
        }
      }
      continue;
    }
    const isWorkflow = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/u.test(file);
    if (!isWorkflow && !/^\.env(?:\.|$)/u.test(name)) continue;
    const source = cache.project.read(file) ?? "";
    const start = {
      directory: isWorkflow ? path.join(path.dirname(file), "../..") : path.dirname(file),
      isRepositoryRoot: isWorkflow,
    };
    for (const line of (isWorkflow ? joinRunValues(source) : source).matchAll(SHELL_LINE)) {
      if (/^\s*#/u.test(line[0])) continue;
      const text = SINGLE_QUOTED_RUN.test(line[0]) ? line[0].replaceAll("''", "\\'") : line[0];
      if (isWorkflow && /\btailor\b/u.test(text)) {
        uses.push(...configOptionUses(file, source, { text, start: line.index }, start));
      }
      for (const match of text.matchAll(CONFIG_PATH_ENV)) {
        uses.push({
          file,
          ...lineAt(source, line.index + match.index),
          value: match[2]!,
          directory: directoryAt(text, match.index, start),
          deploysTogether: true,
        });
      }
    }
  }
  return {
    resolved: uses.flatMap(({ value, directory, ...use }) =>
      directory === null ? [] : [{ ...use, paths: splitPaths(value, directory) }],
    ),
    unresolved: uses.flatMap(({ value, directory, ...use }) =>
      directory === null ? [{ ...use, candidates: candidatePaths(cache.project, value) }] : [],
    ),
  };
}

class UnionFind {
  private readonly parent = new Map<string, string>();

  find(key: string): string {
    let root = key;
    while (this.parent.has(root) && this.parent.get(root) !== root) root = this.parent.get(root)!;
    this.parent.set(key, root);
    return root;
  }

  union(a: string, b: string): void {
    const rootA = this.find(a);
    const rootB = this.find(b);
    if (rootA !== rootB) this.parent.set(rootB, rootA);
  }
}

/**
 * The configs that may own a service another config declares as external.
 * @param configs - The project's configs
 * @param referrer - The config that declares it
 * @param ref - The external service
 * @returns The configs, and whether the one listed is known to be the owner
 */
function possibleOwners(
  configs: PossibleOwner[],
  referrer: ConfigModule,
  ref: ServiceRef,
): { owners: PossibleOwner[]; settled: boolean } {
  const others = configs.filter((config) => config !== referrer);
  const defines = (config: PossibleOwner, matches: (own: ServiceRef) => boolean) =>
    config.services.some((own) => !own.external && own.service === ref.service && matches(own));
  if (ref.definition !== undefined) {
    const owners = others.filter((config) =>
      defines(config, (own) => own.definition === ref.definition),
    );
    if (owners.length === 1) return { owners, settled: true };
  }
  if (ref.name === null) return { owners: [], settled: false };
  const named = others.filter((config) => defines(config, (own) => own.name === ref.name));
  const owners = others.filter(
    (config) =>
      named.includes(config) || config.unread || defines(config, (own) => own.name === null),
  );
  return { owners, settled: owners.length === 1 && named.length === 1 };
}

/**
 * How a report names a service, such as `db namespace "main"` or `Auth service "shop-auth"`.
 * @param ref - The service
 * @returns Its description
 */
function describeService(ref: ServiceRef): string {
  const name = ref.name === null ? "" : ` "${ref.name}"`;
  switch (ref.service) {
    case "db":
    case "resolver":
      return `${ref.service} namespace${name}`;
    case "auth":
      return `Auth service${name}`;
    case "idp":
      return `IdP${name}`;
  }
}

function howToSettle(owners: PossibleOwner[], unmergeable: PossibleOwner[]): string {
  const byHand = owners.filter((owner) => unmergeable.includes(owner));
  if (byHand.length === owners.length) {
    return "so this config was not converted. The codemod can merge none of them: find the owner, then merge the two into one `defineWorkspace()` config by hand.";
  }
  const script =
    "so these configs were not converted. To settle it, undo the changes of this run, add a package.json script that deploys this config together with its owner (`tailor deploy -c <owner>,<this config>`), then run `tailor upgrade` again with the same `--from`.";
  if (byHand.length === 0) return script;
  return `${script} If the owner is ${byHand.map((owner) => owner.path).join(" or ")}, which the codemod cannot merge, merge the two into one \`defineWorkspace()\` config by hand instead.`;
}

function configAt(configs: ConfigModule[], configOrDir: string): ConfigModule | undefined {
  return configs.find((config) => config.path === configOrDir || config.dir === configOrDir);
}

/**
 * Group the configs that deploy to one workspace: a config declaring as external a service
 * another config defines, and configs one `tailor deploy`, `TAILOR_CONFIG_PATH`, or setup
 * target deploys together. When several configs may define the external service, a config grouped
 * with exactly one of them otherwise uses that one's; else all of them are grouped and blocked.
 * So are configs a command may deploy together after a `cd` the codemod cannot read.
 * @param scan - The project's configs
 * @param uses - Where scripts and workflows name config paths
 * @param lock - The lock file, if any
 * @returns The groups, in the order of their first member
 */
export function groupConfigs(
  { configs, unmergeable, possiblyNamed }: ConfigScan,
  uses: ConfigPathUses,
  lock: Lock | null,
  exists: (relativePath: string) => boolean,
): ConfigGroup[] {
  const groups = new UnionFind();
  const blockers = new Map<string, Report[]>();
  const block = (config: ConfigModule, report: Report) => {
    blockers.set(config.path, [...(blockers.get(config.path) ?? []), report]);
  };

  const unsettled: Array<{ config: ConfigModule; ref: ServiceRef; owners: PossibleOwner[] }> = [];
  for (const config of configs) {
    groups.find(config.path);
    for (const ref of config.services) {
      if (!ref.external) continue;
      const { owners, settled } = possibleOwners(
        [...configs, ...possiblyNamed, ...unmergeable],
        config,
        ref,
      );
      if (settled && unmergeable.includes(owners[0]!)) {
        block(config, {
          file: config.path,
          node: ref.node,
          message: `The ${describeService(ref)} is external, and ${owners[0]!.path}, which defines it, is not one the codemod can merge, so this config was not converted. Merge the two into one \`defineWorkspace()\` config by hand.`,
        });
      } else if (settled && !possiblyNamed.includes(owners[0]!)) {
        groups.union(config.path, owners[0]!.path);
      } else if (owners.length > 0) unsettled.push({ config, ref, owners });
      else {
        block(config, {
          file: config.path,
          node: ref.node,
          message: `The ${describeService(ref)} is external, but no config in this project defines it, so the config was not converted.`,
        });
      }
    }
  }

  const together = [
    ...uses.resolved
      .filter((use) => use.deploysTogether)
      .map((use) => ({ paths: use.paths, source: `${use.file}:${use.line}` })),
    ...(lock?.multiConfigTargetDirs() ?? []).map((paths) => ({ paths, source: lock!.path })),
  ];
  for (const { paths, source } of together) {
    if (paths.length < 2) continue;
    const present = paths.flatMap((entry) => configAt(configs, entry) ?? []);
    for (const member of present.slice(1)) groups.union(present[0]!.path, member.path);
    if (present.length === 0) continue;
    const outside = paths.filter((entry) => entry.startsWith("../"));
    const unreadable = paths.filter(
      (entry) =>
        !entry.startsWith("../") &&
        configAt(configs, entry) === undefined &&
        (exists(entry) || exists(`${entry}/tailor.config.ts`)),
    );
    if (outside.length > 0) {
      block(present[0]!, {
        file: present[0]!.path,
        node: present[0]!.call,
        message: `${source} deploys this config together with ${outside.join(", ")}, outside the upgraded directory, so it was not converted. Run the upgrade from a directory that holds all of them.`,
      });
    }
    if (unreadable.length > 0) {
      block(present[0]!, {
        file: present[0]!.path,
        node: present[0]!.call,
        message: `${source} deploys this config together with ${unreadable.join(", ")}, which the conversion cannot read, so it was not converted.`,
      });
    }
  }

  const ambiguous = unsettled.filter(
    ({ config, owners }) =>
      owners.filter((owner) => groups.find(owner.path) === groups.find(config.path)).length !== 1,
  );
  for (const { config, ref, owners } of ambiguous) {
    for (const owner of owners) groups.union(config.path, owner.path);
    block(config, {
      file: config.path,
      node: ref.node,
      message: `The ${describeService(ref)} is external, and the conversion cannot tell which config defines it (${owners.map((owner) => owner.path).join(", ")}), ${howToSettle(owners, unmergeable)}`,
    });
  }

  const possiblyTogether = uses.unresolved
    .filter((use) => use.deploysTogether)
    .flatMap((use) => use.candidates.map((paths) => ({ paths, source: `${use.file}:${use.line}` })))
    .filter(({ paths }) => new Set(paths.map((entry) => groups.find(entry))).size > 1);
  for (const { paths, source } of possiblyTogether) {
    const [first, ...rest] = paths.flatMap((entry) => configAt(configs, entry) ?? []);
    if (!first) continue;
    for (const member of rest) groups.union(first.path, member.path);
    const others = paths.filter((entry) => entry !== first.path);
    block(first, {
      file: first.path,
      node: first.call,
      message: `${source} may deploy this config together with ${others.join(", ")}, but the codemod cannot tell which directory its \`cd\` commands lead to, so these configs were not converted. To settle it, undo the changes of this run, reach the directory with a \`cd\` to a path relative to where the command starts, with no ${CONDITIONAL_FORMS} before it, or add a package.json script that deploys these configs together (\`tailor deploy -c <config>,<config>\`), then run \`tailor upgrade\` again with the same \`--from\`.`,
    });
  }

  const byRoot = new Map<string, ConfigGroup>();
  for (const config of configs) {
    const root = groups.find(config.path);
    const group = byRoot.get(root) ?? { members: [], blockers: [] };
    group.members.push(config);
    group.blockers.push(...(blockers.get(config.path) ?? []));
    byRoot.set(root, group);
  }
  return [...byRoot.values()];
}
