import { stripVTControlCharacters } from "node:util";
import { Code, ConnectError } from "@connectrpc/connect";
import * as path from "pathe";
import { afterEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { z } from "zod";
import { captureStderr } from "#/cli/test-helpers/capture-output";
import { CIPromptError, logger, resetSecretRegistry } from "#/cli/ui/logger";
import { getErrorDiagnostics, withErrorDiagnostics } from "./error-diagnostics";
import { errorToJson, serializeError } from "./error-json";
import {
  CLIError,
  errorSummary,
  formatCommandHint,
  internalError,
  isCLIError,
  locatedCLIError,
  locatedMessage,
  toError,
  typeOnlyImportHint,
} from "./errors";
import type { Jsonifiable } from "type-fest";

afterEach(() => {
  resetSecretRegistry();
});

describe("typeOnlyImportHint", () => {
  test("suggests import type for a missing named export", () => {
    const error = new SyntaxError(
      "The requested module './types.ts' does not provide an export named 'Row'",
    );

    const hint = typeOnlyImportHint(error);

    expect(hint).toContain("import type");
    expect(hint).toContain("'Row'");
    expect(hint).toContain("verbatimModuleSyntax");
  });

  test("ignores a missing default export", () => {
    const error = new SyntaxError(
      "The requested module './config.ts' does not provide an export named 'default'",
    );

    expect(typeOnlyImportHint(error)).toBeUndefined();
  });

  test("suggests for a name that merely starts with 'default'", () => {
    const error = new SyntaxError(
      "The requested module './types.ts' does not provide an export named 'defaultRow'",
    );

    expect(typeOnlyImportHint(error)).toContain("'defaultRow'");
  });

  test("ignores unrelated syntax errors", () => {
    expect(typeOnlyImportHint(new SyntaxError("Unexpected token '}'"))).toBeUndefined();
  });

  test("ignores non-syntax errors with a matching message", () => {
    const error = new Error(
      "The requested module './types.ts' does not provide an export named 'Row'",
    );

    expect(typeOnlyImportHint(error)).toBeUndefined();
  });
});

describe("errorToJson", () => {
  test("keeps diagnostic types JSON-compatible", () => {
    expectTypeOf<CLIError["context"]>().toExtend<Jsonifiable | undefined>();
    expectTypeOf<ReturnType<typeof errorToJson>>().toExtend<Jsonifiable>();
  });

  test("preserves machine-actionable CLI error fields", () => {
    const error = CLIError({
      code: "WORKSPACE_NOT_FOUND",
      message: "No workspaces are available.",
      suggestion: "Create a workspace.",
      command: "deploy",
      next: {
        command: "tailor",
        args: ["deploy", "--create-workspace", "--workspace-name", "example"],
      },
      context: { availableRegions: ["us-west"] },
    });

    expect(errorToJson(error)).toEqual({
      error: {
        code: "WORKSPACE_NOT_FOUND",
        message: "No workspaces are available.",
        suggestion: "Create a workspace.",
        help: { command: "tailor", args: ["deploy", "--help"] },
        next: {
          command: "tailor",
          args: ["deploy", "--create-workspace", "--workspace-name", "example"],
        },
        context: { availableRegions: ["us-west"] },
      },
    });
  });

  test("serializes a stable fallback when the error context is not JSON-compatible", () => {
    const error = CLIError({
      code: "WORKSPACE_NOT_FOUND",
      message: "No workspaces are available.",
      // @ts-expect-error BigInt cannot be serialized in a CLI error context.
      context: { availableRegions: 1n },
    });

    expect(JSON.parse(serializeError(error, { includeStack: true }))).toEqual({
      error: {
        code: "WORKSPACE_NOT_FOUND",
        message: "No workspaces are available.",
      },
    });
  });

  test("normalizes unexpected errors", () => {
    expect(errorToJson(new Error("broken"))).toEqual({
      error: { code: "UNEXPECTED_ERROR", message: "broken" },
    });
    expect(errorToJson("broken")).toEqual({
      error: { code: "UNKNOWN_ERROR", message: "broken" },
    });
  });

  test("gives non-interactive prompt failures a stable code", () => {
    expect(errorToJson(new CIPromptError())).toEqual({
      error: {
        code: "INTERACTIVE_PROMPT_REQUIRED",
        message: expect.stringContaining("required options explicitly"),
      },
    });
  });

  test.each([
    { code: Code.PermissionDenied, errorCode: "RPC_PERMISSION_DENIED", remedy: "workspace role" },
    { code: Code.Unauthenticated, errorCode: "RPC_UNAUTHENTICATED", remedy: "tailor login" },
  ])(
    "preserves the Connect RPC error code $errorCode, with a suggestion that names the profile option beside its flag",
    ({ code, errorCode, remedy }) => {
      expect(errorToJson(new ConnectError("denied", code))).toEqual({
        error: {
          code: errorCode,
          message: expect.stringContaining("denied"),
          suggestion: expect.stringMatching(
            new RegExp(`same profile \\(\`profile\` / \`--profile\`\\)[\\s\\S]*${remedy}`),
          ),
        },
      });
    },
  );

  test("uses Windows-compatible quoting for human next commands on Windows", () => {
    using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const error = CLIError({
      code: "WORKSPACE_SELECTION_REQUIRED",
      message: "Choose a workspace.",
      next: {
        command: "tailor",
        args: [
          "deploy",
          "--config",
          "C:\\Users\\Jane Doe\\tailor.config.ts",
          "--workspace-id",
          "<workspace-id>",
        ],
      },
    });

    expect(error.format()).toContain(
      'tailor deploy --config "C:\\Users\\Jane Doe\\tailor.config.ts" --workspace-id "<workspace-id>"',
    );
  });

  test("names a PowerShell and a cmd.exe next command when the Windows shells quote differently", () => {
    using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    const error = CLIError({
      code: "WORKSPACE_SELECTION_REQUIRED",
      message: "Choose a workspace.",
      next: {
        command: "tailor",
        args: ["deploy", "--config", "C:\\work\\%APPDATA%\\tailor.config.ts"],
      },
    });

    expect(error.format()).toContain(
      `Run \`tailor deploy --config 'C:\\work\\%APPDATA%\\tailor.config.ts'\` in PowerShell or \`tailor deploy --config "C:\\work\\%%cd:~,%APPDATA%%cd:~,%\\tailor.config.ts"\` in cmd.exe.`,
    );
  });

  test("leaves shell-safe command hint values unquoted", () => {
    using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");

    expect(
      formatCommandHint({ command: "tailor", args: ["deploy", "--config=custom.config.ts"] }),
    ).toBe("`tailor deploy --config=custom.config.ts`");
  });

  test("single-quotes POSIX-unsafe command hint values", () => {
    using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");

    expect(
      formatCommandHint({ command: "tailor", args: ["deploy", "--config=weird $config.ts"] }),
    ).toBe("`tailor deploy '--config=weird $config.ts'`");
  });

  test("keeps one Windows command line when both shells read the double-quoted arguments alike", () => {
    using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");

    expect(
      formatCommandHint({
        command: "tailor",
        args: ["deploy", "--config", "C:\\work\\!SECRET!\\tailor.config.ts"],
      }),
    ).toBe('`tailor deploy --config "C:\\work\\!SECRET!\\tailor.config.ts"`');
  });

  test("names a PowerShell and a cmd.exe command line when the Windows shells quote differently", () => {
    using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");

    expect(
      formatCommandHint({ command: "tailor", args: ["deploy", "--config=%APPDATA%.config.ts"] }),
    ).toBe(
      `\`tailor deploy '--config=%APPDATA%.config.ts'\` in PowerShell or \`tailor deploy "--config=%%cd:~,%APPDATA%%cd:~,%.config.ts"\` in cmd.exe`,
    );
  });

  test("includes a stack trace only when requested", () => {
    const error = new Error("broken");

    expect(errorToJson(error, { includeStack: true }).error.stack).toBe(error.stack);
    expect(errorToJson(error).error).not.toHaveProperty("stack");
  });

  test("carries the type-only import suggestion for a missing named export", () => {
    const error = new SyntaxError(
      "The requested module './types.ts' does not provide an export named 'Row'",
    );

    expect(errorToJson(error).error.suggestion).toContain("import type");
  });

  test("includes a Connect RPC stack trace when requested", () => {
    const error = new ConnectError("permission denied", Code.PermissionDenied);

    expect(errorToJson(error, { includeStack: true }).error.stack).toBe(error.stack);
    expect(errorToJson(error).error).not.toHaveProperty("stack");
  });
});

describe("CLIError formatting", () => {
  test("indents every line of a multi-line suggestion", () => {
    const error = CLIError({
      code: "MIGRATION_SCRIPT_SKIP_CONFLICT",
      message: "Conflict.",
      suggestion:
        "Clear the acknowledgment:\n  tailor tailordb migration script 0001\nOr delete migrate.ts.",
    });

    const lines = error.format().split("\n");
    const suggestionLineIndex = lines.findIndex((line) => line.includes("Suggestion:"));
    expect(lines[suggestionLineIndex + 1]).toBe("    tailor tailordb migration script 0001");
    expect(lines[suggestionLineIndex + 2]).toBe("  Or delete migrate.ts.");
  });

  test("indents every line of a multi-line details string", () => {
    const error = CLIError({
      code: "DEPLOY_VALIDATION_FAILED",
      message: "Deploy failed.",
      details: "first line\nsecond line",
    });

    const lines = error.format().split("\n");
    const detailsLineIndex = lines.findIndex((line) => line.includes("Details:"));
    expect(lines[detailsLineIndex]).toContain("first line");
    expect(lines[detailsLineIndex + 1]).toMatch(/^\s{2}second line$/);
  });

  test("puts the source location before the message", () => {
    const error = withErrorDiagnostics(
      CLIError({ code: "SYNTAX_INVALID", message: "Invalid syntax: Expression expected" }),
      { location: { file: path.join(process.cwd(), "tailordb/item.ts"), line: 3 } },
    );

    expect(stripVTControlCharacters(error.format())).toBe(
      "Error [SYNTAX_INVALID]: tailordb/item.ts:3: Invalid syntax: Expression expected",
    );
  });
});

describe("locatedMessage", () => {
  const file = path.join(process.cwd(), "tailordb/item.ts");

  test("returns the message of an error without a source location", () => {
    expect(locatedMessage(new Error("item table is broken"))).toBe("item table is broken");
  });

  test("puts the source file before the message", () => {
    const error = withErrorDiagnostics(new Error("item table is broken"), { location: { file } });

    expect(locatedMessage(error)).toBe("tailordb/item.ts: item table is broken");
  });

  test("puts the source line after the file", () => {
    const error = withErrorDiagnostics(new Error("Expression expected"), {
      location: { file, line: 3 },
    });

    expect(locatedMessage(error)).toBe("tailordb/item.ts:3: Expression expected");
  });

  test("leaves the message of an error that formats itself, as seed validate throws", () => {
    const error = withErrorDiagnostics(
      Object.assign(new Error("seed data is invalid"), { format: () => "report" }),
      { location: { file, line: 3 } },
    );

    expect(locatedMessage(error)).toBe("seed data is invalid");
  });

  test("puts the source file before the message of a ZodError, whose format() does not return a string", () => {
    const { error: zodError } = z.string().safeParse(1);
    if (!zodError) throw new Error("expected a validation error");
    const error = withErrorDiagnostics(zodError, { location: { file } });

    expect(locatedMessage(error)).toBe(`tailordb/item.ts: ${zodError.message}`);
  });
});

describe("locatedCLIError", () => {
  test("carries the file and line as its context and its source location", () => {
    const error = locatedCLIError(
      { file: "/project/seed/item.jsonl", line: 3 },
      { code: "SEED_DATA_INVALID", message: "Row is not valid JSON.", context: { file: "stale" } },
    );

    expect(error).toMatchObject({
      code: "SEED_DATA_INVALID",
      message: "Row is not valid JSON.",
      context: { file: "/project/seed/item.jsonl", line: 3 },
    });
    expect(getErrorDiagnostics(error).location).toEqual({
      file: "/project/seed/item.jsonl",
      line: 3,
    });
  });

  test("leaves line out of the context when the location has none", () => {
    const error = locatedCLIError(
      { file: "/project/tailor.config.ts" },
      { code: "AUTH_CONFIG_REQUIRED", message: "No Auth.", context: { executor: "sync" } },
    );

    expect(error.context).toEqual({ executor: "sync", file: "/project/tailor.config.ts" });
  });
});

describe("CLIError redaction", () => {
  test("redacts a multi-line secret in details and suggestion", () => {
    logger.registerSecret("sk-first\nsk-second");
    const error = CLIError({
      code: "AUTH_TOKEN_EXPIRED",
      message: "Authentication failed.",
      details: "sent sk-first\nsk-second",
      suggestion: "rotate sk-first\nsk-second",
    });

    using stderr = captureStderr();
    logger.error(error.format());
    const output = stripVTControlCharacters(stderr.output);

    expect(output).not.toMatch(/sk-(first|second)/);
    expect(output).toContain("Details: sent <redacted>");
    expect(output).toContain("Suggestion: rotate <redacted>");
  });

  test("redacts a secret that POSIX quoting rewrites in next args", () => {
    using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    logger.registerSecret("it's-secret");
    const error = CLIError({
      code: "AUTH_TOKEN_EXPIRED",
      message: "Authentication failed.",
      next: { command: "tailor", args: ["login", "--token", "it's-secret"] },
    });

    using stderr = captureStderr();
    logger.error(error.format());
    const output = stripVTControlCharacters(stderr.output);

    expect(output).not.toContain("s-secret");
    expect(output).toContain("Next: Run `tailor login --token '<redacted>'`.");
  });

  test("redacts a secret that PowerShell and cmd.exe quoting rewrite in next args", () => {
    using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    logger.registerSecret("it's-%secret%");
    const error = CLIError({
      code: "AUTH_TOKEN_EXPIRED",
      message: "Authentication failed.",
      next: { command: "tailor", args: ["login", "--token", "it's-%secret%"] },
    });

    using stderr = captureStderr();
    logger.error(error.format());
    const output = stripVTControlCharacters(stderr.output);

    expect(output).not.toContain("secret%");
    expect(output).toContain('Next: Run `tailor login --token "<redacted>"`.');
  });

  test("redacts a secret in a command hint embedded in the suggestion", () => {
    using _platform = vi.spyOn(process, "platform", "get").mockReturnValue("linux");
    logger.registerSecret("it's-secret");
    const error = CLIError({
      code: "AUTH_TOKEN_EXPIRED",
      message: "Authentication failed.",
      suggestion: `Run ${formatCommandHint({ command: "tailor", args: ["login", "--token", "it's-secret"] })}.`,
    });

    using stderr = captureStderr();
    logger.error(error.format());
    const output = stripVTControlCharacters(stderr.output);

    expect(output).not.toContain("s-secret");
    expect(output).toContain("Suggestion: Run `tailor login --token '<redacted>'`.");
  });
});

describe("CLIError cause", () => {
  test("keeps the cause on the error object without serializing it", () => {
    const cause = new Error("connection reset");
    const error = CLIError({ code: "VAULT_NOT_FOUND", message: "Vault not found.", cause });

    expect(error.cause).toBe(cause);
    expect(errorToJson(error).error).toEqual({
      code: "VAULT_NOT_FOUND",
      message: "Vault not found.",
    });
  });

  test("leaves cause unset when not provided", () => {
    expect(Object.hasOwn(CLIError({ code: "CONFIG_INVALID", message: "x" }), "cause")).toBe(false);
  });
});

describe("internalError", () => {
  test("is a plain Error reported as UNEXPECTED_ERROR", () => {
    const cause = new Error("root");
    const error = internalError("no manifest generated", { cause });

    expect(error).toBeInstanceOf(Error);
    expect(isCLIError(error)).toBe(false);
    expect(error.name).toBe("Error");
    expect(error.cause).toBe(cause);
    expect(errorToJson(error).error).toEqual({
      code: "UNEXPECTED_ERROR",
      message: "no manifest generated",
    });
  });
});

describe("toError", () => {
  test("returns Error instances unchanged", () => {
    const error = new Error("as-is");
    expect(toError(error)).toBe(error);
  });

  test("wraps non-Error values and keeps them as cause", () => {
    const error = toError({ status: 500 });
    expect(error.message).toBe("[object Object]");
    expect(error.cause).toEqual({ status: 500 });
  });
});

describe("errorSummary", () => {
  test("keeps details and suggestion for CLI errors", () => {
    const error = CLIError({
      code: "MIGRATION_FILE_VERSION_UNSUPPORTED",
      message: "Unsupported version 7.",
      details: "Supported versions 1-6.",
      suggestion: "Upgrade the SDK.",
    });

    expect(errorSummary(error)).toBe(
      "Unsupported version 7.\nSupported versions 1-6.\nUpgrade the SDK.",
    );
  });

  test("falls back to the message or string form", () => {
    expect(errorSummary(new Error("plain"))).toBe("plain");
    expect(errorSummary("text")).toBe("text");
  });

  test("puts the source location before the message of a CLI error", () => {
    const error = withErrorDiagnostics(
      CLIError({
        code: "SYNTAX_INVALID",
        message: "Invalid syntax: Expression expected",
        suggestion: "Fix the expression.",
      }),
      { location: { file: path.join(process.cwd(), "tailordb/item.ts"), line: 3 } },
    );

    expect(errorSummary(error)).toBe(
      "tailordb/item.ts:3: Invalid syntax: Expression expected\nFix the expression.",
    );
  });

  test("puts the source location before the message of a plain error", () => {
    const error = withErrorDiagnostics(new Error("item table is broken"), {
      location: { file: path.join(process.cwd(), "tailordb/item.ts") },
    });

    expect(errorSummary(error)).toBe("tailordb/item.ts: item table is broken");
  });

  test("keeps the suggestion of an RPC failure", () => {
    expect(errorSummary(new ConnectError("no route", Code.Unavailable))).toBe(
      "[unavailable] no route\nCheck network connectivity and platform availability. A write may already have completed; inspect the current resource state before retrying.",
    );
  });

  test("keeps the suggestion attached to a plain error", () => {
    const error = withErrorDiagnostics(new Error("item table is broken"), {
      location: { file: path.join(process.cwd(), "tailordb/item.ts") },
      suggestion: "Fix the table.",
    });

    expect(errorSummary(error)).toBe("tailordb/item.ts: item table is broken\nFix the table.");
  });

  test("suggests import type for a missing named export", () => {
    const error = new SyntaxError(
      "The requested module './types.ts' does not provide an export named 'Row'",
    );

    expect(errorSummary(error)).toBe(`${error.message}\n${typeOnlyImportHint(error)}`);
  });
});
