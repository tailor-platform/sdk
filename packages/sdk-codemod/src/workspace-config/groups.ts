import * as path from "pathe";
import type { ConfigModule, PossibleOwner, ServiceRef } from "./config-module";
import type { Lock } from "./lock";
import type { ModuleCache, Report } from "./project";

/** Configs that deploy to one workspace, and what keeps them from being converted together. */
export type ConfigGroup = {
  members: ConfigModule[];
  /** Externals no member defines, and configs deployed together with members outside the project. */
  blockers: Report[];
};

const DEPLOY_COMMAND =
  /(?:^|[\s;&|("'])(?:(?:npx|bunx|pnpm(?:\s+exec)?|yarn)\s+)?(?:[^\s;&|("'=]*\/)?tailor\s+deploy\b([^;&|]*)/gu;
const CONFIG_OPTION = /(?:^|\s)(?:-c|--config)(?:=|\s+)(["']?)([^\s"')]+)\1/gu;
const CONFIG_PATH_ENV = /\bTAILOR_CONFIG_PATH\s*[:=]\s*(["']?)([^\s"'#]+)\1/gu;
const CHANGE_DIRECTORY = /(?:^|[\s;&|("'])cd(?:\s+([^;&|]*?))?\s*(?=[;&|])/gu;
/** A `cd` target relative to the current directory, with no variable or command output in it. */
const STATIC_DIRECTORY =
  /^(?!\\?["']?(?:[-~/]|[A-Za-z]:))(?:(\\?["'])([^"'$`%]+)\1|([^\s"'$`%]+))$/u;
const SUBSHELL = /\([^()]*\)/gu;
const QUOTED = /(\\?["'])[^]*?(?<!\\)\1/gu;
/** A line, joined with the lines a trailing `\` continues it onto. */
const SHELL_LINE = /^(?:.*\\\r?\n)*.*$/gmu;
const RUN_KEY = /^(\s*(?:-\s+)?)run:[ \t]*(.*)/u;
/** A `run:` value YAML reads with `''` as one quote, which the same-length `\'` stands for. */
const SINGLE_QUOTED_RUN = /^\s*(?:-\s+)?run:[ \t]*'/u;

/** A use of config paths in a script or workflow, with where it is. */
export type ConfigPathUse = {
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

function lineAt(source: string, index: number): { line: number; excerpt: string } {
  const start = source.lastIndexOf("\n", index - 1) + 1;
  const end = source.indexOf("\n", index);
  return {
    line: source.slice(0, index).split("\n").length,
    excerpt: source.slice(start, end === -1 ? undefined : end).trim(),
  };
}

/**
 * Replace with spaces the line breaks YAML folds in the `run:` values of a workflow, so each folded
 * value reads as one line at the same indices.
 * @param source - The workflow's contents
 * @returns The contents with those line breaks replaced
 */
function foldRunValues(source: string): string {
  const lines = source.split("\n");
  const indent = (line: string) => line.search(/\S/u);
  const folded = new Set<number>();
  for (let index = 0; index < lines.length; index += 1) {
    const key = RUN_KEY.exec(lines[index]!);
    if (!key || key[2]!.startsWith("|")) continue;
    const inValue = (line: string) => indent(line) === -1 || indent(line) > key[1]!.length;
    let end = index + 1;
    while (end < lines.length && inValue(lines[end]!)) end += 1;
    const block = key[2]!.startsWith(">");
    const start = block ? index + 1 : index;
    const contentIndent = indent(lines.slice(start, end).find((line) => indent(line) !== -1) ?? "");
    // YAML keeps the line breaks around blank lines and, in a `>` block, around more-indented
    // ones; a comment ends a plain value.
    const folds = (line: string) =>
      block ? indent(line) === contentIndent : /^\s*[^\s#]/u.test(line);
    for (let line = start; line + 1 < end; line += 1)
      if (folds(lines[line]!) && folds(lines[line + 1]!)) folded.add(line);
    index = end - 1;
  }
  return lines
    .map((line, index) => (folded.has(index) ? `${line.replace(/\r$/u, " ")} ` : `${line}\n`))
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
 * subshell or quoted string that ends before the offset does not count, and one to anything but a
 * `STATIC_DIRECTORY` returns to the directory the command line starts in.
 * @param command - The command line
 * @param index - Offset in it
 * @param baseDir - Project-relative directory it starts in
 * @returns The project-relative directory
 */
function directoryAt(command: string, index: number, baseDir: string): string {
  const before = withoutSubshells(command.slice(0, index)).replaceAll(QUOTED, (quoted) =>
    /cd\s/u.test(quoted) ? "" : quoted,
  );
  return [...before.matchAll(CHANGE_DIRECTORY)].reduce((dir, change) => {
    const target = STATIC_DIRECTORY.exec(change[1] ?? "");
    return target ? path.join(dir, target[2] ?? target[3]!) : baseDir;
  }, baseDir);
}

/**
 * The `-c`/`--config` options of the `tailor` commands in a command line.
 * @param file - Project-relative path of the file that holds the command line
 * @param source - The file's contents
 * @param command - The command line
 * @param command.text - Its text
 * @param command.start - Where it starts in `source`
 * @param baseDir - Project-relative directory the command runs in
 * @returns Each option, located at its own line
 */
function configOptionUses(
  file: string,
  source: string,
  command: { text: string; start: number },
  baseDir: string,
): ConfigPathUse[] {
  const deploys = [...command.text.matchAll(DEPLOY_COMMAND)];
  return [...command.text.matchAll(CONFIG_OPTION)].map((option) => ({
    file,
    ...lineAt(source, command.start + option.index + option[0].search(/\S/u)),
    paths: splitPaths(option[2]!, directoryAt(command.text, option.index, baseDir)),
    deploysTogether: deploys.some((match) => match[1]!.includes(option[0].trim())),
  }));
}

/**
 * Find the scripts and workflows that name config paths: `-c`/`--config` in package.json scripts
 * and workflow steps, and `TAILOR_CONFIG_PATH` in package.json scripts, workflows, and `.env` files.
 * @param cache - Module cache of the project
 * @returns Each use
 */
export function findConfigPathUses(cache: ModuleCache): ConfigPathUse[] {
  const uses: ConfigPathUse[] = [];
  for (const file of cache.project.paths) {
    const name = path.basename(file);
    if (name === "package.json") {
      const source = cache.project.read(file) ?? "";
      for (const command of source.matchAll(/"(?:[^"\\]|\\.)*"/gu)) {
        const text = command[0].slice(1, -1).replaceAll(/\\(["\\])/gu, "$1");
        if (!/\btailor\b/u.test(text)) continue;
        uses.push(
          ...configOptionUses(file, source, { text, start: command.index + 1 }, path.dirname(file)),
        );
        const deploys = text.search(DEPLOY_COMMAND) !== -1;
        for (const match of text.matchAll(CONFIG_PATH_ENV)) {
          uses.push({
            file,
            ...lineAt(source, command.index),
            paths: splitPaths(match[2]!, directoryAt(text, match.index, path.dirname(file))),
            deploysTogether: deploys,
          });
        }
      }
      continue;
    }
    const isWorkflow = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/u.test(file);
    if (!isWorkflow && !/^\.env(?:\.|$)/u.test(name)) continue;
    const source = cache.project.read(file) ?? "";
    const baseDir = isWorkflow ? path.join(path.dirname(file), "../..") : path.dirname(file);
    for (const line of (isWorkflow ? foldRunValues(source) : source).matchAll(SHELL_LINE)) {
      if (/^\s*#/u.test(line[0])) continue;
      const text = SINGLE_QUOTED_RUN.test(line[0]) ? line[0].replaceAll("''", "\\'") : line[0];
      if (isWorkflow && /\btailor\b/u.test(text)) {
        uses.push(...configOptionUses(file, source, { text, start: line.index }, baseDir));
      }
      for (const match of text.matchAll(CONFIG_PATH_ENV)) {
        uses.push({
          file,
          ...lineAt(source, line.index + match.index),
          paths: splitPaths(match[2]!, directoryAt(text, match.index, baseDir)),
          deploysTogether: true,
        });
      }
    }
  }
  return uses;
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
 * @param configs - The project's `defineConfig()` configs
 * @param unmergeable - The configs that may own a service of theirs but cannot be merged with them
 * @param uses - Where scripts and workflows name config paths
 * @param lock - The lock file, if any
 * @returns The groups, in the order of their first member
 */
export function groupConfigs(
  configs: ConfigModule[],
  unmergeable: PossibleOwner[],
  uses: ConfigPathUse[],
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
      const { owners, settled } = possibleOwners([...configs, ...unmergeable], config, ref);
      if (settled && unmergeable.includes(owners[0]!)) {
        block(config, {
          file: config.path,
          node: ref.node,
          message: `The ${describeService(ref)} is external, and ${owners[0]!.path}, which defines it, is not one the codemod can merge, so this config was not converted. Merge the two into one \`defineWorkspace()\` config by hand.`,
        });
      } else if (settled) groups.union(config.path, owners[0]!.path);
      else if (owners.length > 0) unsettled.push({ config, ref, owners });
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
    ...uses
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
