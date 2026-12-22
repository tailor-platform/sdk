import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { beforeEach, describe, expect, test } from "vitest";

const script = fileURLToPath(new URL("check-declarations.js", import.meta.url));

let root;

beforeEach(() => {
  root = tempDirForTest("check-declarations-");
});

function writePackage(name, packageJson, files) {
  const dir = join(root, "packages", name);
  const all = { "package.json": JSON.stringify({ name, ...packageJson }), ...files };
  for (const [file, content] of Object.entries(all)) {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
  }
}

const exportingTypes = (file) => ({ exports: { ".": { types: file, default: "./index.js" } } });

const circularAlias =
  "declare namespace sandbox {\n  type Sandbox = Sandbox;\n}\nexport type S = sandbox.Sandbox;\n";

function check() {
  const { status, stdout, stderr } = spawnSync(process.execPath, [script, root], {
    encoding: "utf8",
  });
  return { status, output: stdout + stderr };
}

describe("check-declarations", { timeout: 60_000 }, () => {
  test("fails on a published declaration that only skipLibCheck would hide", () => {
    writePackage("broken", exportingTypes("./dist/index.d.mts"), {
      "dist/index.d.mts": circularAlias,
    });

    const { status, output } = check();

    expect(status).toBe(1);
    expect(output).toContain("TS2456");
  });

  test("passes when every exported declaration type-checks", () => {
    writePackage("fine", exportingTypes("./dist/index.d.ts"), {
      "dist/index.d.ts": "export type S = string;\n",
    });

    expect(check().status).toBe(0);
  });

  test("fails when an exported declaration has not been built", () => {
    writePackage("unbuilt", exportingTypes("./dist/index.d.mts"), {});

    const { status, output } = check();

    expect(status).toBe(1);
    expect(output).toContain("TS6053");
  });

  const wildcard = { exports: { "./vendor/*": "./dist/vendor/*.d.mts" } };

  test("checks every declaration a wildcard export matches, nested ones included", () => {
    writePackage("wildcard", wildcard, {
      "dist/vendor/fine.d.mts": "export {};\n",
      "dist/vendor/nested/broken.d.mts": circularAlias,
    });

    const { status, output } = check();

    expect(status).toBe(1);
    expect(output).toContain("TS2456");
  });

  test("fails when a wildcard export matches nothing", () => {
    writePackage("published", exportingTypes("./dist/index.d.ts"), {
      "dist/index.d.ts": "export {};\n",
    });
    writePackage("unbuilt", wildcard, {});

    const { status, output } = check();

    expect(status).toBe(1);
    expect(output).toContain("TS6053");
  });

  test("leaves private packages out", () => {
    writePackage("published", exportingTypes("./dist/index.d.ts"), {
      "dist/index.d.ts": "export {};\n",
    });
    writePackage(
      "internal",
      { private: true, ...exportingTypes("./dist/index.d.mts") },
      { "dist/index.d.mts": circularAlias },
    );

    expect(check().status).toBe(0);
  });

  test("fails instead of passing when it finds no declaration to check", () => {
    writePackage("cli-only", {}, {});

    expect(check().status).toBe(1);
  });
});
