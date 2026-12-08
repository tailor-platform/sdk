import { describe, expect, test } from "vitest";
import { lintDiagnosticsWithLocalRule, lintMessagesWithLocalRule } from "./test-helpers/local-rule";

const RULE = "local(import-boundaries)";

function diagnostics(options: object, fileName: string, lines: string[]) {
  return lintMessagesWithLocalRule({
    rule: "import-boundaries",
    level: "error",
    options: { files: ["src/**"], aliases: { "#/": "src/" }, ...options },
    fileName,
    source: [...lines, ""].join("\n"),
  }).filter(({ rule }) => rule === RULE);
}

function flaggedLines(options: object, fileName: string, lines: string[]) {
  return diagnostics(options, fileName, lines).map(({ line }) => line);
}

function messages(options: object, fileName: string, line: string) {
  return diagnostics(options, fileName, [line]).map(({ message }) => message);
}

const zones = {
  zones: [
    {
      name: "src/a modules",
      files: ["src/a/**"],
      imports: [
        { to: ["src/b/**/types"], allow: "type" },
        { to: ["src/b/keep", "src/b/kept/**"], allow: "all" },
        { to: ["src/b/**"], allow: "none", hint: "Use src/c instead." },
        { packages: ["zod"], allow: "type" },
        { packages: ["@scope/pkg"], allow: "none" },
      ],
    },
  ],
};

const importForms = (spec: string) => [
  `import { v } from "${spec}";`,
  `import type { T } from "${spec}";`,
  `import { type T1 } from "${spec}";`,
  `import { type T2, v2 } from "${spec}";`,
  `import {} from "${spec}";`,
  `export { v3 } from "${spec}";`,
  `export type { T3 } from "${spec}";`,
  `export { type T4 } from "${spec}";`,
  `export * from "${spec}";`,
  `export type * from "${spec}";`,
  `import "${spec}";`,
  `export const load = () => import("${spec}");`,
  `export type R = import("${spec}").T;`,
  `export type Q = typeof import("${spec}");`,
  `export {} from "${spec}";`,
];

describe("local/import-boundaries zones", () => {
  test("lets only type-only forms through a type entry", () => {
    expect(flaggedLines(zones, "src/a/x.ts", importForms("#/b/y/types"))).toEqual([
      1, 4, 5, 6, 9, 11, 12, 15,
    ]);
  });

  test("rejects every form through a none entry", () => {
    expect(flaggedLines(zones, "src/a/x.ts", importForms("#/b/y/z"))).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
    ]);
  });

  test("resolves aliased, relative, and extension-bearing specifiers to the same module", () => {
    expect(
      flaggedLines(zones, "src/a/x/y.ts", [
        'import { v1 } from "#/b/z";',
        'import { v2 } from "../../b/z";',
        'import { v3 } from "../../b/keep.js";',
        'import { v4 } from "../../b/keep.ts";',
        'import { v5 } from "#/b/keep?raw";',
        'import { v6 } from "./b/z";',
        'import { v7 } from "./sub/b/z";',
      ]),
    ).toEqual([1, 2]);
  });

  test("resolves only the declared aliases", () => {
    expect(
      flaggedLines({ ...zones, aliases: undefined }, "src/a/x.ts", [
        'import { v1 } from "#/b/x";',
        'import { v2 } from "../b/x";',
      ]),
    ).toEqual([2]);
    expect(
      flaggedLines({ ...zones, aliases: { "#/": "src/", pkg: "src/b/index" } }, "src/a/x.ts", [
        'import { v1 } from "pkg";',
        'import { v2 } from "pkg/sub";',
        'import { v3 } from "pkgx";',
      ]),
    ).toEqual([1]);
  });

  test("matches a folder import by the folder's index", () => {
    expect(
      flaggedLines(zones, "src/a/x.ts", [
        'import { v1 } from "#/b";',
        'import { v2 } from "../b";',
      ]),
    ).toEqual([1, 2]);
  });

  test("decides by the first entry that matches the module", () => {
    expect(
      flaggedLines(zones, "src/a/x.ts", [
        'import { v1 } from "#/b/keep";',
        'import { v2 } from "#/b/kept/x";',
        'import { v3 } from "#/b/keeper";',
      ]),
    ).toEqual([3]);
  });

  test("matches packages by package name", () => {
    expect(
      flaggedLines(zones, "src/a/x.ts", [
        'import { z } from "zod";',
        'import { z as z4 } from "zod/v4";',
        'import type { ZodType } from "zod/v4";',
        'import { zodiac } from "zodiac";',
        'import { zod } from "@scope/zod";',
        'import { p } from "@scope/pkg/sub";',
        'import { o } from "@scope/other";',
      ]),
    ).toEqual([1, 2, 6]);
  });

  test("applies every zone that matches the importer, and the strictest verdict wins", () => {
    const options = {
      zones: [
        { name: "a", files: ["src/a/**"], imports: [{ to: ["src/b/**"], allow: "type" }] },
        {
          name: "a types",
          files: ["src/a/**/types.ts"],
          imports: [
            { to: ["src/b/**"], allow: "all" },
            { to: ["src/c/**"], allow: "none" },
          ],
        },
      ],
    };
    expect(
      flaggedLines(options, "src/a/types.ts", [
        'import { v } from "#/b/x";',
        'import type { T } from "#/c/x";',
        'import type { U } from "#/b/x";',
      ]),
    ).toEqual([1, 2]);
    const typeThenNone = {
      zones: [
        { name: "a", files: ["src/a/**"], imports: [{ to: ["src/b/**"], allow: "type" }] },
        {
          name: "a types",
          files: ["src/a/**/types.ts"],
          imports: [{ to: ["src/b/**"], allow: "none" }],
        },
      ],
    };
    expect(messages(typeThenNone, "src/a/types.ts", 'import { v } from "#/b/x";')).toEqual([
      "a types must not import `#/b/x`.",
    ]);
    expect(flaggedLines(options, "src/a/other.ts", ['import type { T } from "#/c/x";'])).toEqual(
      [],
    );
  });

  test("checks only files the declaration and the zone cover", () => {
    const options = {
      ignore: ["**/*.test.ts"],
      zones: [
        {
          name: "a",
          files: ["src/a/**"],
          excludeFiles: ["src/a/skip/**"],
          imports: [{ to: ["src/b/**"], allow: "none" }],
        },
      ],
    };
    const line = ['import { v } from "#/b/x";'];
    expect(flaggedLines(options, "src/a/x.ts", line)).toEqual([1]);
    expect(flaggedLines(options, "src/a/skip/x.ts", line)).toEqual([]);
    expect(flaggedLines(options, "src/a/x.test.ts", line)).toEqual([]);
    expect(flaggedLines(options, "src/a/x.test-d.ts", line)).toEqual([1]);
  });

  test("reports a multi-line import on its first line, so a disable comment above it applies", () => {
    const lines = ["import {", "  v1,", "  v2,", '} from "#/b/x";'];
    expect(flaggedLines(zones, "src/a/x.ts", lines)).toEqual([1]);
    expect(
      flaggedLines(zones, "src/a/x.ts", [
        "// eslint-disable-next-line local/import-boundaries -- probe",
        ...lines,
      ]),
    ).toEqual([]);
  });

  test("skips an import() whose source is not a string literal", () => {
    expect(
      flaggedLines(zones, "src/a/x.ts", [
        "export const load = (name: string) => import(name);",
        "export const loadB = () => import(`#/b/${'x'}`);",
      ]),
    ).toEqual([]);
  });

  test("names the zone, the specifier, and the hint", () => {
    expect(messages(zones, "src/a/x.ts", 'import { v } from "#/b/x";')).toEqual([
      "src/a modules must not import `#/b/x`. Use src/c instead.",
    ]);
    expect(messages(zones, "src/a/x.ts", 'import { v } from "#/b/x/types";')).toEqual([
      "src/a modules may import `#/b/x/types` only as a type.",
    ]);
  });
});

const layers = {
  layers: {
    root: "src/l",
    excludeFiles: ["src/**/test-helpers/**", "src/**/*.test-d.ts"],
    order: [
      { name: "low", entries: ["low", "ts-hook"] },
      { name: "middle", entries: "*" },
      { name: "high", entries: ["high", "main"] },
    ],
  },
};

describe("local/import-boundaries layers", () => {
  test("rejects an import into a higher layer", () => {
    expect(
      flaggedLines(layers, "src/l/low/a.ts", [
        'import { v1 } from "#/l/mid/x";',
        'import { v2 } from "../high";',
        'import { v3 } from "../main";',
        'import { v4 } from "#/l/unlisted/x";',
        'import type { T } from "#/l/high/x";',
      ]),
    ).toEqual([1, 2, 3, 4, 5]);
    expect(
      flaggedLines(layers, "src/l/low/deep/a.ts", ['import { v } from "../../mid/x";']),
    ).toEqual([1]);
  });

  test("allows imports within a layer and into lower layers", () => {
    expect(
      flaggedLines(layers, "src/l/mid/a.ts", [
        'import { v1 } from "#/l/low/x";',
        'import { v2 } from "#/l/other/x";',
        'import { v3 } from "./b";',
      ]),
    ).toEqual([]);
    expect(flaggedLines(layers, "src/l/low/a.ts", ['import { v } from "../ts-hook.mjs";'])).toEqual(
      [],
    );
    expect(
      flaggedLines(layers, "src/l/main.ts", [
        'import { v1 } from "./high/x";',
        'import { v2 } from "./mid/x";',
      ]),
    ).toEqual([]);
  });

  test("checks only imports between modules under the root", () => {
    expect(
      flaggedLines(layers, "src/l/low/a.ts", [
        'import { v1 } from "#/other/x";',
        'import { v2 } from "zod";',
      ]),
    ).toEqual([]);
    expect(flaggedLines(layers, "src/other/a.ts", ['import { v } from "#/l/high/x";'])).toEqual([]);
    expect(
      flaggedLines(layers, "src/l/low/test-helpers/a.ts", ['import { v } from "#/l/high/x";']),
    ).toEqual([]);
    expect(
      flaggedLines(layers, "src/l/low/a.test-d.ts", ['import { v } from "#/l/high/x";']),
    ).toEqual([]);
  });

  test("names both layers", () => {
    expect(messages(layers, "src/l/low/a.ts", 'import { v } from "#/l/mid/x";')).toEqual([
      "src/l/low is in the low layer and must not import src/l/mid from the higher middle layer. Move the code both need into a layer both may import.",
    ]);
  });
});

const privateCommands = {
  private: [
    {
      path: "src/p/*",
      allowFrom: ["src/main.ts"],
      excludeFiles: ["src/**/test-helpers/**"],
      hint: "Move the code other modules use into src/{name}/.",
    },
  ],
};

describe("local/import-boundaries private", () => {
  test("rejects an import into another capture of the path", () => {
    expect(
      flaggedLines(privateCommands, "src/p/a/x.ts", [
        'import { v1 } from "#/p/b/y";',
        'import { v2 } from "../b";',
        'import { v3 } from "#/p/c";',
        'import type { T } from "#/p/b/y";',
      ]),
    ).toEqual([1, 2, 3, 4]);
    expect(
      flaggedLines(privateCommands, "src/p/c.ts", [
        'import { v1 } from "#/p/a/x";',
        'import { v2 } from "./a/x";',
      ]),
    ).toEqual([1, 2]);
    expect(flaggedLines(privateCommands, "src/q/x.ts", ['import { v } from "#/p/a";'])).toEqual([
      1,
    ]);
    expect(
      flaggedLines(privateCommands, "src/p/ab/x.ts", ['import { v } from "#/p/a/y";']),
    ).toEqual([1]);
  });

  test("allows imports within one capture, from allowFrom, and from excluded files", () => {
    expect(
      flaggedLines(privateCommands, "src/p/a/x.ts", [
        'import { v1 } from "./y";',
        'import { v2 } from "#/p/a/z/w";',
        'import { v3 } from "#/q/y";',
      ]),
    ).toEqual([]);
    expect(flaggedLines(privateCommands, "src/p/c.ts", ['import type { C } from "./c";'])).toEqual(
      [],
    );
    expect(flaggedLines(privateCommands, "src/main.ts", ['import { v } from "#/p/a";'])).toEqual(
      [],
    );
    expect(
      flaggedLines(privateCommands, "src/q/test-helpers/x.ts", ['import { v } from "#/p/a";']),
    ).toEqual([]);
  });

  test("checks a private path whose brace alternatives span different depths", () => {
    const options = { private: [{ path: "src/{b/x,c}/y" }] };
    expect(
      flaggedLines(options, "src/q/x.ts", [
        'import { v1 } from "#/c/y";',
        'import { v2 } from "#/c/y/z";',
        'import { v3 } from "#/b/x/y/z";',
      ]),
    ).toEqual([1, 2, 3]);
    expect(flaggedLines(options, "src/c/y/a.ts", ['import { v } from "./z";'])).toEqual([]);
  });

  test("checks each nested private folder that holds the import, outermost first", () => {
    const options = { private: [{ path: "src/{a,a/b}/*" }] };
    expect(messages(options, "src/a/b/x/m.ts", 'import { v } from "#/a/b/x/k";')).toEqual([]);
    expect(messages(options, "src/a/b/x/m.ts", 'import { v } from "#/a/b/c/d";')).toEqual([
      "This import reaches into src/a/b/c, which only its own modules may import.",
    ]);
    expect(messages(options, "src/q/x.ts", 'import { v } from "#/a/b/c/d";')).toEqual([
      "This import reaches into src/a/b, which only its own modules may import.",
    ]);
  });

  test("checks only importers the declaration's files cover", () => {
    expect(
      flaggedLines(privateCommands, "scripts/x.ts", ['import { v } from "../src/p/a/x";']),
    ).toEqual([]);
  });

  test("names the capture and fills the hint", () => {
    expect(messages(privateCommands, "src/q/x.ts", 'import { v } from "#/p/deploy/x";')).toEqual([
      "This import reaches into src/p/deploy, which only its own modules may import. Move the code other modules use into src/deploy/.",
    ]);
    expect(
      messages(
        { private: [{ path: "src/p/*" }] },
        "src/q/x.ts",
        'import { v } from "#/p/deploy/x";',
      ),
    ).toEqual(["This import reaches into src/p/deploy, which only its own modules may import."]);
  });
});

describe("local/import-boundaries", () => {
  test("reports one diagnostic for an import both private and layers reject", () => {
    const options = {
      ...privateCommands,
      layers: {
        root: "src",
        order: [
          { name: "low", entries: "*" },
          { name: "high", entries: ["p"] },
        ],
      },
    };
    expect(messages(options, "src/q/x.ts", 'import { v } from "#/p/deploy/x";')).toEqual([
      "This import reaches into src/p/deploy, which only its own modules may import. Move the code other modules use into src/deploy/.",
    ]);
  });

  test("reports a zone's verdict before the private and layer checks", () => {
    const options = {
      ...privateCommands,
      zones: [
        {
          name: "src/z modules",
          files: ["src/z/**"],
          imports: [{ to: ["src/p/**"], allow: "none" }],
        },
      ],
    };
    expect(messages(options, "src/z/x.ts", 'import { v } from "#/p/deploy/x";')).toEqual([
      "src/z modules must not import `#/p/deploy/x`.",
    ]);
  });

  const invalid = (options: object | undefined, configFileName?: string) =>
    lintDiagnosticsWithLocalRule({
      rule: "import-boundaries",
      level: "error",
      options: options && { files: ["src/**"], ...options },
      fileName: "src/a/x.ts",
      source: 'import { v } from "#/b/x";\n',
      configFileName,
    })
      .filter(({ code }) => code === undefined)
      .map(({ message }) => message.match(/local\/import-boundaries: [^\n]*/)?.[0]);

  const zone = { name: "a", files: ["src/a/**"] };
  const entry = { to: ["src/b/**"], allow: "none" };
  const order = (entries: (string[] | "*")[]) => ({
    layers: { root: "src", order: entries.map((e, i) => ({ name: `${i}`, entries: e })) },
  });
  test.each<[object, string]>([
    [{ unknown: true }, "unknown option `unknown`"],
    [{ zones: [{ name: "a", imports: [entry] }] }, "zone `a`: `files` must not be empty"],
    [{ zones: [{ ...zone, imports: [entry], extra: 1 }] }, "zone `a`: unknown option `extra`"],
    [
      { zones: [{ ...zone, imports: [{ ...entry, extra: 1 }] }] },
      "zone `a`: unknown option `extra`",
    ],
    [
      { layers: { root: "src", order: [{ name: "x", entries: "*" }], extra: 1 } },
      "layers: unknown option `extra`",
    ],
    [{ private: [{ path: "src/p/*", extra: 1 }] }, "private: unknown option `extra`"],
    [
      { zones: [{ ...zone, imports: [{ to: ["src/b/**"], allow: "maybe" }] }] },
      'zone `a`: `allow` must be "none", "type", or "all"',
    ],
    [{ zones: [{ ...zone, imports: [] }] }, "zone `a`: `imports` must not be empty"],
    [
      { zones: [{ ...zone, imports: [{ allow: "none" }] }] },
      "zone `a`: an import entry needs `to` or `packages`",
    ],
    [order(["*", "*"]), 'layers: exactly one layer must have `entries: "*"`'],
    [order([["a"], ["a"], "*"]), "layers: `a` is listed in two layers"],
    [{ zones: [{ files: ["src/a/**"], imports: [entry] }] }, "zone: `name` is required"],
    [{ zones: [{ name: "", files: ["src/a/**"], imports: [entry] }] }, "zone: `name` is required"],
    [
      { layers: { root: "src", order: [{ name: "x", entries: "*", extra: 1 }] } },
      "layers: unknown option `extra`",
    ],
    [{ layers: { order: [{ name: "x", entries: "*" }] } }, "layers: `root` is required"],
    [{ layers: { root: "src" } }, "layers: `order` must not be empty"],
    [{ layers: { root: "src", order: [] } }, "layers: `order` must not be empty"],
    [{ layers: { root: "src", order: [{ entries: "*" }] } }, "layers: `name` is required"],
    [
      { layers: { root: "src", order: [{ name: "x", entries: "args" }] } },
      'layers: `entries` must be an array or "*"',
    ],
    [{ private: [{ allowFrom: ["src/main.ts"] }] }, "private: `path` is required"],
    [{ private: [{ path: "src/**/p/*" }] }, "private: `path` must not contain `**`"],
    [{ ignore: "**/*.test.ts" }, "`ignore` must be an array"],
    [{ zones: {} }, "`zones` must be an array"],
    [{ private: {} }, "`private` must be an array"],
    [
      { zones: [{ ...zone, excludeFiles: "x", imports: [entry] }] },
      "zone `a`: `excludeFiles` must be an array",
    ],
    [
      { zones: [{ ...zone, imports: [{ to: "src/b/**", allow: "none" }] }] },
      "zone `a`: `to` must be an array",
    ],
    [
      { zones: [{ ...zone, imports: [{ packages: "zod", allow: "none" }] }] },
      "zone `a`: `packages` must be an array",
    ],
    [
      { layers: { ...order(["*"]).layers, excludeFiles: "x" } },
      "layers: `excludeFiles` must be an array",
    ],
    [{ private: [{ path: "src/p/*", allowFrom: "x" }] }, "private: `allowFrom` must be an array"],
    [
      { private: [{ path: "src/p/*", excludeFiles: "x" }] },
      "private: `excludeFiles` must be an array",
    ],
    [{ private: [{ path: "src/p/*", hint: 1 }] }, "private: `hint` must be a string"],
    [{ zones: [null] }, "each `zones` item must be an object"],
    [{ zones: [{ ...zone, imports: [null] }] }, "zone `a`: each `imports` item must be an object"],
    [{ layers: { root: "src", order: ["x"] } }, "layers: each `order` item must be an object"],
    [{ private: [["src/p/*"]] }, "each `private` item must be an object"],
    [{ layers: null }, "layers: must be an object"],
    [{ layers: { root: "src", order: "x" } }, "layers: `order` must be an array"],
    [{ files: [1] }, "`files` items must be strings"],
    [
      { zones: [{ ...zone, files: [1], imports: [entry] }] },
      "zone `a`: `files` items must be strings",
    ],
    [
      { zones: [{ ...zone, imports: [{ to: [1], allow: "none" }] }] },
      "zone `a`: `to` items must be strings",
    ],
    [
      { zones: [{ ...zone, imports: [{ ...entry, hint: 1 }] }] },
      "zone `a`: `hint` must be a string",
    ],
    [
      {
        layers: {
          root: "src",
          order: [
            { name: "x", entries: [1] },
            { name: "y", entries: "*" },
          ],
        },
      },
      "layers: `entries` items must be strings",
    ],
    [{ private: [{ path: 1 }] }, "private: `path` must be a string"],
    [{ aliases: ["src/"] }, "aliases: must be an object"],
    [{ aliases: { "#/": 1 } }, "aliases: `#/` must map to a string"],
    [{ aliases: { "": "src/" } }, "aliases: a key must not be empty"],
    [
      { aliases: { "pkg/*": "src/b/*" } },
      "aliases: `pkg/*` must not contain `*`; end a key with `/` to map a prefix",
    ],
  ])("throws on an invalid declaration: %j", (options, message) => {
    expect(invalid(options)).toEqual([`local/import-boundaries: ${message}`]);
  });

  test("throws when the rule has no options", () => {
    expect(invalid(undefined)).toEqual(["local/import-boundaries: `files` must not be empty"]);
  });

  test("throws when no .oxlintrc.json is above the importer", () => {
    expect(invalid({}, "oxlint.json")).toEqual([
      "local/import-boundaries: no .oxlintrc.json above the linted file",
    ]);
  });
});
