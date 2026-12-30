import * as fs from "node:fs";
import { stripVTControlCharacters } from "node:util";
import { TraceMap, type DecodedSourceMap } from "@jridgewell/trace-mapping";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, test, expect } from "vitest";
import {
  parseStackTrace,
  extractInlineSourcemap,
  mapStackFrames,
  formatMappedError,
  formatErrorWithSourcemap,
  type StackFrame,
  type MappedStackFrame,
} from "./stack-trace";

describe("parseStackTrace", () => {
  test("parses standard V8 stack trace with rpc error prefix", () => {
    const error = [
      "rpc error: code = Aborted desc = Error: intentional executor error",
      "    at M (file:///test-run--error-test.js:1:12192)",
      "    at Object.body (file:///test-run--error-test.js:1:12349)",
      "    at I (file:///test-run--error-test.js:1:12594)",
      "    at <eval>:17:38",
    ].join("\n");

    const result = parseStackTrace(error);

    expect(result.errorMessage).toBe("Error: intentional executor error");
    expect(result.frames).toHaveLength(3);
    expect(result.frames[0]).toEqual({
      functionName: "M",
      file: "file:///test-run--error-test.js",
      line: 1,
      column: 12192,
    });
    expect(result.frames[1]).toEqual({
      functionName: "Object.body",
      file: "file:///test-run--error-test.js",
      line: 1,
      column: 12349,
    });
    expect(result.frames[2]).toEqual({
      functionName: "I",
      file: "file:///test-run--error-test.js",
      line: 1,
      column: 12594,
    });
  });

  test("returns empty frames for error without stack trace", () => {
    const error = "Script execution failed with unknown error";

    const result = parseStackTrace(error);

    expect(result.errorMessage).toBe("Script execution failed with unknown error");
    expect(result.frames).toHaveLength(0);
  });

  test.each<{ name: string; stackLines: string[]; expectedFrame: StackFrame }>([
    {
      name: "skips eval frames without file:/// prefix",
      stackLines: [
        "rpc error: code = Aborted desc = TypeError: undefined is not a function",
        "    at fn (file:///bundle.js:1:100)",
        "    at <eval>:17:38",
      ],
      expectedFrame: { functionName: "fn", file: "file:///bundle.js", line: 1, column: 100 },
    },
    {
      name: "parses anonymous function frames (no function name)",
      stackLines: [
        "rpc error: code = Aborted desc = Error: test",
        "    at file:///bundle.js:1:500",
      ],
      expectedFrame: {
        functionName: "<anonymous>",
        file: "file:///bundle.js",
        line: 1,
        column: 500,
      },
    },
    {
      name: "parses Windows file URLs with drive letter",
      stackLines: [
        "rpc error: code = Aborted desc = Error: test",
        "    at fn (file:///C:/Users/dev/project/bundle.js:1:100)",
      ],
      expectedFrame: {
        functionName: "fn",
        file: "file:///C:/Users/dev/project/bundle.js",
        line: 1,
        column: 100,
      },
    },
  ])("$name", ({ stackLines, expectedFrame }) => {
    const result = parseStackTrace(stackLines.join("\n"));

    expect(result.frames).toHaveLength(1);
    expect(result.frames[0]).toEqual(expectedFrame);
  });

  test.each([
    {
      name: "strips rpc error prefix from error message",
      error:
        "rpc error: code = Aborted desc = RangeError: out of bounds\n    at fn (file:///b.js:1:1)",
      expectedMessage: "RangeError: out of bounds",
    },
    {
      name: "preserves error message without rpc prefix",
      error: "Error: simple error\n    at fn (file:///b.js:1:1)",
      expectedMessage: "Error: simple error",
    },
  ])("$name", ({ error, expectedMessage }) => {
    const result = parseStackTrace(error);

    expect(result.errorMessage).toBe(expectedMessage);
  });

  test("preserves multi-line error messages", () => {
    const error = [
      "rpc error: code = Aborted desc = Error: validation failed",
      "  - field 'name' is required",
      "  - field 'email' must be valid",
      "    at fn (file:///bundle.js:1:100)",
    ].join("\n");

    const result = parseStackTrace(error);

    expect(result.errorMessage).toBe(
      "Error: validation failed\n  - field 'name' is required\n  - field 'email' must be valid",
    );
    expect(result.frames).toHaveLength(1);
  });
});

function makeInlineSourcemapBundle(
  sourcemap: object,
  code = 'console.log("bundled code")',
): string {
  const json = JSON.stringify(sourcemap);
  const base64 = Buffer.from(json).toString("base64");
  return `${code}\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${base64}`;
}

describe("extractInlineSourcemap", () => {
  test("extracts TraceMap from inline sourcemap in bundled code", () => {
    const sourcemap = {
      version: 3,
      sources: ["original.ts"],
      sourcesContent: ['throw new Error("test");'],
      names: [],
      mappings: "AAAA",
    };
    const bundledCode = makeInlineSourcemapBundle(sourcemap);

    const traceMap = extractInlineSourcemap(bundledCode);

    expect(traceMap).not.toBeNull();
  });

  test("returns null when no inline sourcemap is present", () => {
    const bundledCode = 'console.log("no sourcemap here");';

    const traceMap = extractInlineSourcemap(bundledCode);

    expect(traceMap).toBeNull();
  });

  test("returns null for invalid base64 data", () => {
    const bundledCode =
      'console.log("test");\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,!!!invalid!!!';

    const traceMap = extractInlineSourcemap(bundledCode);

    expect(traceMap).toBeNull();
  });
});

// A sourcemap in which every source has a mapping at every position.
function overlappingSourcemap(
  sources: string[],
  positions: [line: number, column: number][],
): DecodedSourceMap {
  const targets = positions.flatMap(([line, column]) =>
    sources.map((_, source) => ({ source, line: line - 1, column: column - 1 })),
  );
  return {
    version: 3,
    file: "bundle.js",
    sources,
    names: [],
    mappings: [targets.map(({ source, line, column }, index) => [index, source, line, column])],
  };
}

describe("mapStackFrames", () => {
  test("returns mapped: null when traceMap is null", () => {
    const frames: StackFrame[] = [
      { functionName: "fn", file: "file:///bundle.js", line: 1, column: 100 },
    ];

    const result = mapStackFrames(frames, null);

    expect(result).toHaveLength(1);
    expect(result[0]!.mapped).toBeNull();
  });

  test("returns mapped: null when sourcemap has no mapping for position", () => {
    const sourcemap = {
      version: 3,
      sources: ["original.ts"],
      sourcesContent: ["x"],
      names: [],
      mappings: "", // Empty mappings
    };
    const bundledCode = makeInlineSourcemapBundle(sourcemap);
    const traceMap = extractInlineSourcemap(bundledCode)!;

    const frames: StackFrame[] = [
      { functionName: "fn", file: "file:///original.ts", line: 1, column: 999 },
    ];

    const result = mapStackFrames(frames, traceMap);

    expect(result).toHaveLength(1);
    expect(result[0]!.mapped).toBeNull();
  });

  test.each([
    {
      name: "a path outside the config's directory",
      source: "../../shared/rates.ts",
      file: "file:///shared/rates.ts",
    },
    {
      name: "a path with Windows separators",
      source: "..\\src\\rates.ts",
      file: "file:///src/rates.ts",
    },
    {
      name: "a name with characters that a URL encodes",
      source: "../src/請求 明細.ts",
      file: "file:///src/請求 明細.ts",
    },
    {
      name: "the entry of `function run`",
      source: ".tailor/test-run/test-run--rates.entry.js",
      file: "file:///.tailor/test-run/test-run--rates.entry.js",
    },
    {
      name: "a file that the sourcemap lists twice, both times with the position",
      source: "../src/shared.ts",
      file: "file:///src/shared.ts",
      sources: ["../src/shared.ts", "../src/shared.ts"],
    },
  ])("maps a frame to the source it names: $name", ({ source, file, sources }) => {
    const traceMap = new TraceMap(
      overlappingSourcemap(sources ?? [source, "../src/later.ts"], [[4, 37]]),
    );

    const [frame] = mapStackFrames(
      [{ functionName: "rateOf", file, line: 4, column: 37 }],
      traceMap,
    );

    expect(frame?.mapped).toEqual({ source, line: 4, column: 37, name: null });
  });

  test("tells two sources with the same URL apart by the position", () => {
    const traceMap = new TraceMap({
      version: 3,
      file: "bundle.js",
      sources: ["../../src/index.ts", "../src/index.ts"],
      names: [],
      // The first source has a mapping on the frame's line too, at an earlier column.
      mappings: [
        [
          [0, 0, 9, 0],
          [14, 1, 9, 3],
        ],
      ],
    });

    const [frame] = mapStackFrames(
      [{ functionName: "add", file: "file:///src/index.ts", line: 10, column: 4 }],
      traceMap,
    );

    expect(frame?.mapped?.source).toBe("../src/index.ts");
  });

  test("returns mapped.name as null even when sourcemap contains an original name", () => {
    // Intentional: V8 function names are already preserved in
    // frame.original.functionName, so we do not override them with the
    // original source name from the sourcemap. This test guards against
    // accidentally propagating origPos.name into mapped.name.
    const traceMap = new TraceMap({
      version: 3,
      file: "bundle.js",
      sources: ["resolvers/target.ts"],
      sourcesContent: ["function throwError() { throw new Error('x'); }"],
      names: ["throwError"],
      // Generated line 1 col 0 → source 0 line 1 col 0, name index 0
      mappings: "AAAAA",
    });

    const frames: StackFrame[] = [
      { functionName: "M", file: "file:///resolvers/target.ts", line: 1, column: 1 },
    ];

    const result = mapStackFrames(frames, traceMap);

    expect(result).toHaveLength(1);
    expect(result[0]!.mapped).not.toBeNull();
    expect(result[0]!.mapped?.name).toBeNull();
  });
});

describe("formatMappedError", () => {
  const sourceContent = [
    'import { createResolver } from "@tailor-platform/sdk";',
    "",
    "function throwError() {",
    '  throw new Error("intentional error");',
    "}",
    "",
    "export default createResolver({",
    "  body: async (context) => {",
    "    throwError();",
    "  },",
    "});",
  ].join("\n");

  test("formats error message with mapped source location and code snippet", () => {
    const frames: MappedStackFrame[] = [
      {
        original: { functionName: "M", file: "file:///bundle.js", line: 1, column: 100 },
        mapped: { source: "resolvers/error-test.ts", line: 4, column: 3, name: "throwError" },
      },
    ];

    const traceMap = new TraceMap({
      version: 3,
      sources: ["resolvers/error-test.ts"],
      sourcesContent: [sourceContent],
      names: [],
      mappings: "",
    });

    const result = formatMappedError("Error: intentional error", frames, traceMap);
    const plain = stripVTControlCharacters(result);

    // Should contain the error message
    expect(plain).toContain("Error: intentional error");
    // Should contain the mapped file path with line:col (clickable in terminal)
    expect(plain).toContain("resolvers/error-test.ts:4:3");
    // Should contain the error line from source
    expect(plain).toContain('throw new Error("intentional error")');
    // Should contain the > marker on the error line
    expect(plain).toContain("> 4");
  });

  test("formats multiple frames", () => {
    const frames: MappedStackFrame[] = [
      {
        original: { functionName: "M", file: "file:///bundle.js", line: 1, column: 100 },
        mapped: { source: "resolvers/error-test.ts", line: 4, column: 3, name: "throwError" },
      },
      {
        original: { functionName: "Object.body", file: "file:///bundle.js", line: 1, column: 200 },
        mapped: { source: "resolvers/error-test.ts", line: 9, column: 5, name: null },
      },
    ];

    const traceMap = new TraceMap({
      version: 3,
      sources: ["resolvers/error-test.ts"],
      sourcesContent: [sourceContent],
      names: [],
      mappings: "",
    });

    const result = formatMappedError("Error: test", frames, traceMap);
    const plain = stripVTControlCharacters(result);

    expect(plain).toContain("resolvers/error-test.ts:4:3");
    expect(plain).toContain("resolvers/error-test.ts:9:5");
  });

  test("shows unmapped frames with dim original info", () => {
    const frames: MappedStackFrame[] = [
      {
        original: { functionName: "fn", file: "file:///bundle.js", line: 1, column: 100 },
        mapped: null,
      },
    ];

    const result = formatMappedError("Error: test", frames, null);
    const plain = stripVTControlCharacters(result);

    // Should still contain the error message
    expect(plain).toContain("Error: test");
    // Should contain the original frame info
    expect(plain).toContain("bundle.js:1:100");
  });

  test("handles frames without source content (no snippet)", () => {
    const frames: MappedStackFrame[] = [
      {
        original: { functionName: "M", file: "file:///bundle.js", line: 1, column: 100 },
        mapped: { source: "resolvers/error-test.ts", line: 4, column: 3, name: null },
      },
    ];

    const traceMap = new TraceMap({
      version: 3,
      sources: ["resolvers/error-test.ts"],
      sourcesContent: [null],
      names: [],
      mappings: "",
    });

    const result = formatMappedError("Error: test", frames, traceMap);
    const plain = stripVTControlCharacters(result);

    // Should have the file path but no code snippet
    expect(plain).toContain("resolvers/error-test.ts:4:3");
  });

  test("prefixes dotfile-rooted paths with ./ so they are not mistaken for relative-path markers", () => {
    // Regression: paths like `.tailor/test-run/...` start with `.` but
    // are not `../` escapes. The display must prefix them with `./` so
    // users can tell they are cwd-relative.
    const frames: MappedStackFrame[] = [
      {
        original: { functionName: "main", file: "file:///bundle.js", line: 1, column: 1 },
        mapped: {
          source: ".tailor/test-run/test-run--add.entry.js",
          line: 16,
          column: 13,
          name: null,
        },
      },
    ];

    const result = formatMappedError("Error: test", frames, null, process.cwd());
    const plain = stripVTControlCharacters(result);

    expect(plain).toContain("./.tailor/test-run/test-run--add.entry.js:16:13");
  });
});

describe("formatErrorWithSourcemap", () => {
  const sourceContent = [
    'import { createResolver } from "@tailor-platform/sdk";',
    "",
    "function throwError() {",
    '  throw new Error("intentional error");',
    "}",
  ].join("\n");

  // Build a sourcemap that maps output line 1, col 0 -> source line 4, col 2
  function makeRealisticBundle(): string {
    const sourcemap = {
      version: 3,
      sources: ["resolvers/error-test.ts"],
      sourcesContent: [sourceContent],
      names: ["throwError"],
      // output (1,0) -> source 0, line 3 (0-based), col 2, name 0
      mappings: "AAGEA",
    };
    return makeInlineSourcemapBundle(
      sourcemap,
      'function M(){throw new Error("intentional error")}M();',
    );
  }

  test("returns formatted error when bundled code has inline sourcemap and error has stack trace", () => {
    const bundledCode = makeRealisticBundle();
    // V8 already applied the sourcemap, so the frame reports original source positions
    const error = [
      "rpc error: code = Aborted desc = Error: intentional error",
      "    at throwError (file:///resolvers/error-test.ts:4:3)",
    ].join("\n");

    const result = formatErrorWithSourcemap(error, bundledCode, "/output");

    expect(result).not.toBeNull();
    const plain = stripVTControlCharacters(result!);
    expect(plain).toContain("Error: intentional error");
    expect(plain).toContain("resolvers/error-test.ts:4:3");
    expect(plain).toContain('throw new Error("intentional error")');
  });

  test("prints every frame of a failed query at the file it names", () => {
    const kysely = "node_modules/kysely/dist";
    const error = [
      "Error: could not obtain the lock",
      "    at Client.queryObject (ext:tailor/tailordb.js:296:19)",
      `    at async file:///${kysely}/kysely.js:1232:24`,
      `    at async SingleConnectionProvider.#n (file:///${kysely}/driver/single-connection-provider.js:24:16)`,
      "    at async lockItem (file:///src/failures.ts:21:10)",
      "    at async file:///src/failures.ts:38:7",
      "    at async Object.body (file:///src/resolvers/fail.ts:10:5)",
      "    at async $tailor_resolver_body (file:///app.fail.body.js:13:2)",
      "    at async <eval>:17:32",
    ].join("\n");
    const bundledCode = makeInlineSourcemapBundle(
      overlappingSourcemap(
        [
          `../${kysely}/kysely.js`,
          `../${kysely}/driver/single-connection-provider.js`,
          "../src/failures.ts",
          "../src/resolvers/fail.ts",
        ],
        [
          [1232, 24],
          [24, 16],
          [21, 10],
          [38, 7],
          [10, 5],
          [13, 2],
        ],
      ),
    );

    const result = formatErrorWithSourcemap(error, bundledCode, path.join(process.cwd(), "dist"));

    const frames = stripVTControlCharacters(result ?? "")
      .split("\n")
      .filter((line) => line.startsWith("  at "));
    expect(frames).toEqual([
      `  at async <anonymous> (./${kysely}/kysely.js:1232:24)`,
      `  at async SingleConnectionProvider.#n (./${kysely}/driver/single-connection-provider.js:24:16)`,
      "  at async lockItem (./src/failures.ts:21:10)",
      "  at async <anonymous> (./src/failures.ts:38:7)",
      "  at async Object.body (./src/resolvers/fail.ts:10:5)",
      "  at async $tailor_resolver_body (app.fail.body.js:13:2)",
    ]);
  });

  test("returns null when the sourcemap names the file of no frame", () => {
    const bundledCode = makeInlineSourcemapBundle(
      overlappingSourcemap(["../src/resolvers/fail.ts"], [[13, 2]]),
    );
    const error = "Error: test\n    at $tailor_resolver_body (file:///app.fail.body.js:13:2)";

    expect(formatErrorWithSourcemap(error, bundledCode, "/output")).toBeNull();
  });

  test("shows no file of the app when two sources with the same URL match every frame", () => {
    const bundledCode = makeInlineSourcemapBundle(
      overlappingSourcemap(
        ["node_modules/frames-dup/index.js", "../../node_modules/frames-dup/index.js"],
        [
          [2, 22],
          [4, 1],
        ],
      ),
    );
    const error = [
      "rpc error: code = Aborted desc = Error: from 1.0.0",
      "    at file:///node_modules/frames-dup/index.js:2:22",
      "    at main (file:///node_modules/frames-dup/index.js:4:1)",
    ].join("\n");

    const result = formatErrorWithSourcemap(error, bundledCode, process.cwd());

    expect(stripVTControlCharacters(result ?? "").split("\n")).toEqual([
      "  Error: from 1.0.0",
      "",
      "  at <anonymous> (node_modules/frames-dup/index.js:2:22)",
      "",
      "  at main (node_modules/frames-dup/index.js:4:1)",
    ]);
  });

  test("returns null when bundled code has no inline sourcemap", () => {
    const bundledCode = 'function M(){throw new Error("test")}M();';
    const error = "rpc error: code = Aborted desc = Error: test\n    at M (file:///b.js:1:1)";

    const result = formatErrorWithSourcemap(error, bundledCode, "/output");

    expect(result).toBeNull();
  });

  test("returns null when error has no stack trace", () => {
    const bundledCode = makeRealisticBundle();
    const error = "Script execution failed with unknown error";

    const result = formatErrorWithSourcemap(error, bundledCode, "/output");

    expect(result).toBeNull();
  });
});

describe("formatMappedError without embedded source text", () => {
  const installedSource = [
    "export function explode(n) {",
    "  if (n > 0) {",
    '    throw new Error("from the installed package");',
    "  }",
    "}",
  ].join("\n");

  function projectWith(files: Record<string, string>): string {
    const bundleDir = tempDirForTest("stack-trace-snippet-");
    for (const [relativePath, content] of Object.entries(files)) {
      const file = path.join(bundleDir, relativePath);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, content);
    }
    return bundleDir;
  }

  function format(source: string, embedded: string | null, dir: string): string {
    const frames: MappedStackFrame[] = [
      {
        original: { functionName: "explode", file: "file:///bundle.js", line: 1, column: 100 },
        mapped: { source, line: 3, column: 5, name: "explode" },
      },
    ];
    const traceMap = new TraceMap({
      version: 3,
      sources: [source],
      sourcesContent: [embedded],
      names: [],
      mappings: "",
    });
    return stripVTControlCharacters(formatMappedError("Error: boom", frames, traceMap, dir));
  }

  test("reads the snippet of an installed package from its file on disk", () => {
    const dir = projectWith({ "node_modules/lib/index.js": installedSource });

    const plain = format("node_modules/lib/index.js", null, dir);

    expect(plain).toContain('throw new Error("from the installed package")');
    expect(plain).toContain("> 3");
  });

  test("reads the snippet of a file in a node_modules dot-directory from its file on disk", () => {
    const generated =
      "node_modules/.pnpm/@prisma+client@6.0.0/node_modules/.prisma/client/index.js";
    const dir = projectWith({ [generated]: installedSource });

    const plain = format(generated, null, dir);

    expect(plain).toContain('throw new Error("from the installed package")');
    expect(plain).toContain("> 3");
  });

  test("prefers the embedded source text over the file on disk", () => {
    const dir = projectWith({ "node_modules/lib/index.js": installedSource });
    const embedded = ["a", "b", "embedded text on the error line", "d", "e"].join("\n");

    const plain = format("node_modules/lib/index.js", embedded, dir);

    expect(plain).toContain("embedded text on the error line");
    expect(plain).not.toContain("from the installed package");
  });

  test("shows no snippet, and does not fail, when the installed file is missing", () => {
    const dir = projectWith({});

    const plain = format("node_modules/lib/index.js", null, dir);

    expect(plain).toContain("node_modules/lib/index.js:3:5");
    expect(plain).not.toContain("> 3");
  });

  test("does not read a file that is outside node_modules", () => {
    const dir = projectWith({ "src/own.ts": installedSource });

    const plain = format("src/own.ts", null, dir);

    expect(plain).not.toContain("from the installed package");
  });

  test("does not read through a symlinked package that points outside node_modules", () => {
    const dir = projectWith({ "outside/secret.js": installedSource });
    fs.mkdirSync(path.join(dir, "node_modules"));
    fs.symlinkSync("../outside", path.join(dir, "node_modules/linked"));

    const plain = format("node_modules/linked/secret.js", null, dir);

    expect(plain).not.toContain("from the installed package");
  });

  test("reads through a symlinked package whose target is inside node_modules", () => {
    const dir = projectWith({
      "node_modules/.pnpm/lib@1.0.0/node_modules/lib/index.js": installedSource,
    });
    fs.symlinkSync(".pnpm/lib@1.0.0/node_modules/lib", path.join(dir, "node_modules/lib"));

    const plain = format("node_modules/lib/index.js", null, dir);

    expect(plain).toContain('throw new Error("from the installed package")');
  });

  test("does not read a file that a node_modules path climbs out of node_modules to reach", () => {
    const dir = projectWith({ "secret.txt": installedSource });

    const plain = format("node_modules/../secret.txt", null, dir);

    expect(plain).not.toContain("from the installed package");
  });
});
