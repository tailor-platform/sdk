import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { expect, test } from "vitest";

const execFileAsync = promisify(execFile);

const cliDir = path.dirname(fileURLToPath(import.meta.url));
const fixtureDir = path.join(cliDir, "__test_fixtures__/nonce-propagation");

test("nonce'd entry imports re-evaluate their static-import children per run", async () => {
  const { stdout } = await execFileAsync(process.execPath, [
    path.join(fixtureDir, "runner.mjs"),
    path.join(cliDir, "ts-hook.mjs"),
    path.join(fixtureDir, "entry.ts"),
  ]);
  expect(JSON.parse(stdout.trim())).toEqual({ entryEvaluations: 2, childEvaluations: 2 });
}, 30000);

test("maps runtime errors in a versioned import back to the TypeScript source", async () => {
  const dir = tempDirForTest("tailor-source-map-");
  const entry = path.join(dir, "user module.ts");
  await writeFile(
    entry,
    'interface User {\n  id: string;\n}\n\nconst user: User = { id: "test" };\n\nthrow new Error(user.id);\n',
  );
  const hook = pathToFileURL(path.join(cliDir, "ts-hook.mjs")).href;
  const { stdout } = await execFileAsync(process.execPath, [
    "--enable-source-maps",
    "--input-type=module",
    "--eval",
    `import { registerHooks } from "node:module";
       import { loadSync, resolveSync } from ${JSON.stringify(hook)};
       registerHooks({ load: loadSync, resolve: resolveSync });
       try { await import(${JSON.stringify(pathToFileURL(entry).href + "?tailorImportNonce=1")}); }
       catch (error) { process.stdout.write(error.stack); }`,
  ]);
  expect(stdout).toContain("user module.ts:7:7");
}, 30000);
