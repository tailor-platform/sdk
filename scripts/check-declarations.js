// Type-check every published declaration entry with skipLibCheck off. The repository and the
// templates turn it on, which silently resolves a broken alias in a `.d.ts` to `any`.
import { spawnSync } from "node:child_process";
import { existsSync, globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const targetRoot = resolve(process.argv[2] ?? repoRoot);

function declarationTargets(exported) {
  if (typeof exported === "string") {
    return /\.d\.[cm]?ts$/.test(exported) ? [exported] : [];
  }
  return Object.values(exported ?? {}).flatMap(declarationTargets);
}

const files = globSync("packages/*/package.json", { cwd: targetRoot }).flatMap((manifest) => {
  const packageJson = JSON.parse(readFileSync(join(targetRoot, manifest), "utf8"));
  if (packageJson.private) return [];
  const packageDir = join(targetRoot, dirname(manifest));
  return declarationTargets(packageJson.exports).flatMap((target) => {
    // `*` in an export target also spans directories.
    const matches = target.includes("*")
      ? globSync(target.replaceAll("*", "**/*"), { cwd: packageDir })
      : [];
    // An unmatched target stays, so tsc reports it as missing.
    return (matches.length > 0 ? matches : [target]).map((file) => join(packageDir, file));
  });
});

if (files.length === 0) {
  console.error(`check-declarations: no declaration entry found under ${targetRoot}/packages.`);
  process.exit(1);
}

const typescriptRoot = dirname(createRequire(import.meta.url).resolve("typescript/package.json"));
const tsc = join(typescriptRoot, "bin", "tsc");
if (!existsSync(tsc)) throw new Error(`check-declarations: ${tsc} does not exist.`);

const { status } = spawnSync(
  process.execPath,
  [
    tsc,
    "--ignoreConfig",
    "--noEmit",
    "--strict",
    "--skipLibCheck",
    "false",
    "--target",
    "es2022",
    "--module",
    "esnext",
    "--moduleResolution",
    "bundler",
    "--types",
    "node",
    ...files,
  ],
  { cwd: repoRoot, stdio: "inherit" },
);

if (status !== 0) process.exit(1);
console.log(`check-declarations: ${files.length} declaration entries type-check.`);
