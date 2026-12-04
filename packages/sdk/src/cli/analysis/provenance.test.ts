import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "pathe";
import { describe, expect, test, vi } from "vitest";
import { createOriginLookup } from "./provenance";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return { ...actual, realpathSync: vi.fn(actual.realpathSync) };
});

function withInlineMap(code: string, map: object): string {
  const encoded = Buffer.from(JSON.stringify(map)).toString("base64");
  return `${code}\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${encoded}`;
}

describe("createOriginLookup", () => {
  const projectLine = `db.selectFrom("Order");`;
  const dependencyLine = `dep.selectFrom("x");`;
  // Line 1 maps to line 12 of the project file, line 2 to line 1 of the dependency.
  const codeWithInlineMap = withInlineMap(`${projectLine}\n${dependencyLine}`, {
    version: 3,
    sources: ["/proj/src/resolver/add.ts", "/proj/node_modules/dep/index.js"],
    names: [],
    mappings: "AAWA;ACXA",
  });
  const offsetInProjectCall = projectLine.indexOf("selectFrom");
  const offsetInDependencyCall = projectLine.length + 1 + dependencyLine.indexOf("selectFrom");

  test("maps an offset to the original file and line, and tells project code from dependencies", () => {
    const lookup = createOriginLookup(codeWithInlineMap);
    expect(lookup(offsetInProjectCall)).toEqual({
      file: "/proj/src/resolver/add.ts",
      line: 12,
      project: true,
    });
    expect(lookup(offsetInDependencyCall)?.project).toBe(false);
  });

  test("treats a file in the SDK package as not project code", () => {
    const code = withInlineMap(projectLine, {
      version: 3,
      sources: [path.join(import.meta.dirname, "provenance.ts")],
      names: [],
      mappings: "AAAA",
    });
    expect(createOriginLookup(code)(offsetInProjectCall)?.project).toBe(false);
  });

  test("judges a package linked into node_modules by its real path", () => {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "provenance-")));
    try {
      fs.mkdirSync(path.join(root, "shared-lib"));
      fs.writeFileSync(path.join(root, "shared-lib/queries.ts"), projectLine);
      fs.mkdirSync(path.join(root, "app/node_modules"), { recursive: true });
      fs.symlinkSync(path.join(root, "shared-lib"), path.join(root, "app/node_modules/shared-lib"));
      const code = withInlineMap(projectLine, {
        version: 3,
        sources: [path.join(root, "app/node_modules/shared-lib/queries.ts")],
        names: [],
        mappings: "AAAA",
      });
      expect(createOriginLookup(code)(offsetInProjectCall)).toEqual({
        file: path.join(root, "shared-lib/queries.ts"),
        line: 1,
        project: true,
      });
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("tells project code from dependencies when real paths use backslashes", () => {
    vi.mocked(fs.realpathSync).mockImplementation(((file: string) =>
      file.replaceAll("/", "\\")) as typeof fs.realpathSync);
    try {
      const lookup = createOriginLookup(codeWithInlineMap);
      expect(lookup(offsetInProjectCall)).toEqual({
        file: "/proj/src/resolver/add.ts",
        line: 12,
        project: true,
      });
      expect(lookup(offsetInDependencyCall)).toEqual({
        file: "/proj/node_modules/dep/index.js",
        line: 1,
        project: false,
      });
    } finally {
      vi.mocked(fs.realpathSync).mockRestore();
    }
  });

  test("resolves relative sources against the bundler's output directory", () => {
    const file = path.join(os.tmpdir(), "app/resolvers/add.ts");
    const code = withInlineMap(projectLine, {
      version: 3,
      sources: [path.relative(path.join(process.cwd(), "dist"), file)],
      names: [],
      mappings: "AAEA",
    });
    expect(createOriginLookup(code)(offsetInProjectCall)).toEqual({
      file,
      line: 3,
      project: true,
    });
  });

  test("returns undefined without a sourcemap", () => {
    expect(createOriginLookup("db.selectFrom('Order')")(0)).toBeUndefined();
  });
});
