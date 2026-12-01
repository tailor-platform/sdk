import { describe, expect, test } from "vitest";
import { reportPluginError } from "./plugin-error";

function output(jsonMode = false, verbose = false, message: unknown = "config.ts: failed") {
  const lines: string[] = [];
  const annotations: unknown[] = [];
  return {
    lines,
    annotations,
    logger: {
      jsonMode,
      verbose,
      log: (line: string) => lines.push(line),
      error: (line: string) => lines.push(line),
      debug: (line: string) => {
        if (verbose) lines.push(line);
      },
    },
    errorToJson: (_error: unknown, options?: { includeStack?: boolean }) => ({
      error: { message, ...(options?.includeStack && { stack: "trace" }) },
    }),
    annotateTerminalError: (error: unknown, options: { jsonMode: boolean }) =>
      annotations.push({ error, ...options }),
  };
}

describe("plugin errors", () => {
  test("keeps verbose JSON on one line and passes its mode to annotations", () => {
    const target = output(true, true);
    const error = Object.assign(new Error("failed"), { format: () => "custom report" });
    reportPluginError(error, target);
    expect(target.lines).toEqual(['{"error":{"message":"config.ts: failed","stack":"trace"}}']);
    expect(target.annotations).toEqual([{ error, jsonMode: true }]);
  });

  test("leaves the stack out of JSON by default", () => {
    const target = output(true);
    reportPluginError(new Error("failed"), target);
    expect(target.lines).toEqual(['{"error":{"message":"config.ts: failed"}}']);
  });

  test("keeps formatted details and a verbose stack for human output", () => {
    const target = output(false, true);
    const error = Object.assign(new Error("failed"), {
      format(this: Error) {
        return `${this.message}: details`;
      },
      stack: "trace",
    });
    reportPluginError(error, target);
    expect(target.lines).toEqual(["failed: details", "\nStack trace:\ntrace"]);
    expect(target.annotations).toEqual([{ error, jsonMode: false }]);
  });

  test.each([
    ["a plain error", new Error("failed")],
    [
      "an error whose format returns a non-string",
      Object.assign(new Error("failed"), { format: () => ({ _errors: [] }) }),
    ],
  ])("prints the message of the JSON envelope for %s", (_, error) => {
    const target = output();
    reportPluginError(error, target);
    expect(target.lines).toEqual(["config.ts: failed"]);
  });

  test("falls back to the error's own message when the envelope has no string message", () => {
    const target = output(false, false, null);
    reportPluginError(new Error("failed"), target);
    expect(target.lines).toEqual(["failed"]);
  });

  test("prints a non-error value as unknown", () => {
    const target = output();
    reportPluginError("failure", target);
    expect(target.lines).toEqual(["Unknown error: failure"]);
  });

  test("does not report successful cleanup", () => {
    const target = output();
    reportPluginError(undefined, target);
    expect(target.lines).toEqual([]);
    expect(target.annotations).toEqual([]);
  });
});
