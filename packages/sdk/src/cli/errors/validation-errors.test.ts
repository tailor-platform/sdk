import { Code, ConnectError } from "@connectrpc/connect";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { getErrorDiagnostics, withErrorDiagnostics } from "./error-diagnostics";
import { errorToJson } from "./error-json";
import {
  assertUniqueDefinitionNames,
  atUserModule,
  configInvalidError,
  configIssuesError,
  definitionExportError,
  definitionInvalidError,
  syntaxInvalidError,
} from "./validation-errors";

describe("error factories", () => {
  const file = path.join(process.cwd(), "resolvers/add.ts");
  const { error: zodError } = z.strictObject({ name: z.string() }).safeParse({});
  if (!zodError) throw new Error("expected a validation error");

  test.each([
    [
      "configInvalidError",
      configInvalidError({
        file,
        exportName: "default",
        subject: "Tailor config",
        error: zodError,
      }),
      "Invalid Tailor config:\n",
    ],
    [
      "definitionInvalidError",
      definitionInvalidError({ kind: "resolver", file, exportName: "add", error: zodError }),
      "Invalid resolver `add`:\n",
    ],
    [
      "definitionExportError",
      definitionExportError({ kind: "resolver", file, exportName: "default" }),
      "Resolver must not be the default export.",
    ],
  ])("%s leaves the file to the error's location", (_, error, message) => {
    expect(error.message.startsWith(message)).toBe(true);
    expect(error.message).not.toContain("resolvers/add.ts");
    expect(getErrorDiagnostics(error).location).toEqual({ file });
  });

  test("configIssuesError reports issues that did not come from a schema", () => {
    const issues = [{ path: ["env", "API_KEY"], message: "Secret detected." }];
    const error = configIssuesError({
      file,
      exportName: "default",
      subject: "Tailor config",
      issues,
      details: "Why it is rejected.",
      suggestion: "How to fix it.",
    });

    expect(error.message).toBe("Invalid Tailor config:\n  - env.API_KEY: Secret detected.");
    expect(error).toMatchObject({
      code: "CONFIG_INVALID",
      details: "Why it is rejected.",
      suggestion: "How to fix it.",
      context: { file, exportName: "default", issues },
    });
    expect(getErrorDiagnostics(error).location).toEqual({ file });
  });

  test("syntaxInvalidError leaves the file and line to the error's location", () => {
    const error = syntaxInvalidError({
      code: "InvalidSyntax",
      message: "Expression expected",
      filename: file,
      startLine: 3,
    });

    expect(error?.message).toBe("Invalid syntax: Expression expected");
    expect(error && getErrorDiagnostics(error).location).toEqual({ file, line: 3 });
  });
});

describe("assertUniqueDefinitionNames", () => {
  const file = (name: string) => path.join(process.cwd(), "resolvers", name);
  const definition = (name: string, fileName: string, exportName = "default") => ({
    name,
    file: file(fileName),
    exportName,
  });

  test("accepts definitions with distinct names", () => {
    expect(() =>
      assertUniqueDefinitionNames({
        kind: "resolver",
        namespace: "main",
        definitions: [definition("add", "add.ts"), definition("sub", "sub.ts")],
      }),
    ).not.toThrow();
  });

  test("reports every definition of every duplicated name", () => {
    const definitions = [
      definition("sub", "sub.ts"),
      definition("add", "c.ts"),
      definition("add", "a.ts"),
      definition("sub", "sub-copy.ts"),
      definition("add", "b.ts"),
      definition("mul", "mul.ts"),
    ];

    let error: unknown;
    try {
      assertUniqueDefinitionNames({ kind: "resolver", namespace: "main", definitions });
    } catch (thrown) {
      error = thrown;
    }

    expect(error).toMatchObject({
      code: "DEFINITION_NAME_DUPLICATE",
      message: [
        'Duplicate resolver name "add" found in namespace "main":',
        "  - resolvers/a.ts",
        "  - resolvers/b.ts",
        "  - resolvers/c.ts",
        'Duplicate resolver name "sub" found in namespace "main":',
        "  - resolvers/sub-copy.ts",
        "  - resolvers/sub.ts",
      ].join("\n"),
      suggestion: "Give each resolver a unique name within its namespace.",
      context: {
        kind: "resolver",
        namespace: "main",
        duplicates: [
          {
            name: "add",
            definitions: ["a.ts", "b.ts", "c.ts"].map((name) => ({
              file: file(name),
              exportName: "default",
            })),
          },
          {
            name: "sub",
            definitions: ["sub-copy.ts", "sub.ts"].map((name) => ({
              file: file(name),
              exportName: "default",
            })),
          },
        ],
      },
    });
    expect(getErrorDiagnostics(error as Error).location).toBeUndefined();
  });

  test("names the export of a definition that is not the default export", () => {
    expect(() =>
      assertUniqueDefinitionNames({
        kind: "workflow-job",
        definitions: [
          definition("sync", "jobs.ts", "syncJob"),
          definition("sync", "jobs.ts", "retryJob"),
        ],
      }),
    ).toThrow(
      expect.objectContaining({
        message: [
          'Duplicate workflow job name "sync" found:',
          "  - resolvers/jobs.ts (export: retryJob)",
          "  - resolvers/jobs.ts (export: syncJob)",
        ].join("\n"),
        suggestion: "Give each workflow job a unique name.",
      }),
    );
  });

  test("describes definitions no file exports and names the scope spanning namespaces", () => {
    let error: unknown;
    try {
      assertUniqueDefinitionNames({
        kind: "tailordb-type",
        uniqueAcross: "all TailorDB namespaces in the application",
        definitions: [
          { ...definition("User", "user.ts", "user"), source: 'namespace "main"' },
          { name: "User", source: 'external namespace "shared"' },
          { name: "User" },
        ],
      });
    } catch (thrown) {
      error = thrown;
    }

    expect(error).toMatchObject({
      message: [
        'Duplicate TailorDB type name "User" found:',
        "  - unknown source",
        '  - external namespace "shared"',
        '  - resolvers/user.ts (export: user, namespace "main")',
      ].join("\n"),
      suggestion:
        "Give each TailorDB type a name that is unique across all TailorDB namespaces in the application.",
      context: {
        kind: "tailordb-type",
        duplicates: [
          {
            name: "User",
            definitions: [
              {},
              { source: 'external namespace "shared"' },
              { file: file("user.ts"), exportName: "user", source: 'namespace "main"' },
            ],
          },
        ],
      },
    });
  });
});

describe("atUserModule", () => {
  const file = path.join(process.cwd(), "tailordb/item.ts");

  test("locates an error at the module without changing it", () => {
    const cause = new Error("disk is full");
    const error = new Error("item table is broken", { cause });
    const { stack } = error;

    expect(atUserModule(error, file)).toBe(error);
    expect(error).toMatchObject({ message: "item table is broken", cause, stack });
    expect(getErrorDiagnostics(error).location).toEqual({ file });
  });

  test("keeps the code and the module of an RPC error in its JSON envelope", () => {
    const error = atUserModule(new ConnectError("token expired", Code.Unauthenticated), file);

    expect(errorToJson(error).error).toMatchObject({
      code: "RPC_UNAUTHENTICATED",
      message: "tailordb/item.ts: [unauthenticated] token expired",
    });
  });

  test("keeps the other diagnostics of the error", () => {
    const error = withErrorDiagnostics(new Error("bad"), {
      code: "PLUGIN_GENERATION_FAILED",
      suggestion: "Fix the plugin.",
    });

    atUserModule(error, file);

    expect(getErrorDiagnostics(error)).toEqual({
      code: "PLUGIN_GENERATION_FAILED",
      suggestion: "Fix the plugin.",
      location: { file },
    });
  });

  test("keeps the location of an error located at another source", () => {
    const location = { file: path.join(process.cwd(), "helpers.ts"), line: 2 };
    const error = withErrorDiagnostics(new Error("bad"), { location });

    expect(atUserModule(error, file)).toBe(error);
    expect(getErrorDiagnostics(error).location).toEqual(location);
  });

  test("returns a thrown non-error value as-is", () => {
    expect(atUserModule("broken", file)).toBe("broken");
  });
});
