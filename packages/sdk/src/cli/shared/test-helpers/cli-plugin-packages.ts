import { globSync, readFileSync } from "node:fs";
import { parseSync } from "oxc-parser";
import * as path from "pathe";
import { internalError } from "#/cli/shared/errors";

const repoRoot = path.resolve(import.meta.dirname, "../../../../../..");

/** A package in this repository whose bin is a `tailor-<slug>` CLI plugin executable. */
export interface CliPluginPackage {
  /** npm package name */
  name: string;
  /** Slug `tailor` dispatches to the bin: `tailordb-erd` for `tailor-tailordb-erd` */
  slug: string;
  /** Absolute path of the source module the bin runs */
  entry: string;
}

function binEntry(packageDir: string, name: string, binPath: string): string {
  const shimPath = path.join(packageDir, binPath);
  const { program } = parseSync(shimPath, readFileSync(shimPath, "utf8"));
  for (const statement of program.body) {
    if (statement.type !== "ExpressionStatement") continue;
    const { expression } = statement;
    const imported = expression.type === "AwaitExpression" ? expression.argument : expression;
    if (imported.type !== "ImportExpression" || imported.source.type !== "Literal") continue;
    const { value } = imported.source;
    const distModule = typeof value === "string" ? /^\.\.\/dist\/(.+)\.js$/.exec(value) : null;
    if (distModule) return path.join(packageDir, "src", `${distModule[1]}.ts`);
  }
  throw internalError(`${name}: ${binPath} does not import a ../dist/<module>.js module`);
}

/**
 * List the CLI plugin packages in this repository from their `package.json` bins.
 * @returns Each `tailor-<slug>` bin with its package and the source module it runs
 */
export function cliPluginPackages(): CliPluginPackage[] {
  const plugins = globSync("packages/*/package.json", { cwd: repoRoot }).flatMap((file) => {
    const packageDir = path.join(repoRoot, path.dirname(file));
    const { name, bin } = JSON.parse(readFileSync(path.join(repoRoot, file), "utf8")) as {
      name: string;
      bin?: string | Record<string, string>;
    };
    return Object.entries(typeof bin === "object" ? bin : {}).flatMap(([command, binPath]) =>
      command.startsWith("tailor-")
        ? [
            {
              name,
              slug: command.slice("tailor-".length),
              entry: binEntry(packageDir, name, binPath),
            },
          ]
        : [],
    );
  });
  if (plugins.length === 0) throw internalError(`no tailor-<slug> bin in ${repoRoot}/packages`);
  return plugins;
}
