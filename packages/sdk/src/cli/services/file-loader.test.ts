import { beforeEach, expect, test, vi } from "vitest";
import { collectWarnings, resetPrintedWarnings } from "#/cli/errors/warnings";
import { logger } from "#/cli/ui/logger";
import { loadFilesWithBaseDir as loadFiles } from "#/utils/file-loader";
import { loadFilesWithIgnores } from "./file-loader";

vi.mock("#/utils/file-loader", () => ({ loadFilesWithBaseDir: vi.fn() }));

beforeEach(() => {
  resetPrintedWarnings();
});

test("forwards file loading and warnings to the CLI logger", async () => {
  using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  const config = { files: ["./tables/*.ts"], ignores: [] };
  const files = ["/app/tables/item.ts"];
  vi.mocked(loadFiles).mockImplementation((_config, baseDir, report) => {
    report({
      kind: "globFailed",
      message: 'Failed to glob pattern "./tables/*.ts": Error: glob failure',
      pattern: "./tables/*.ts",
      baseDir,
      error: "Error: glob failure",
    });
    return { files, baseDir };
  });

  const { value, warnings } = await collectWarnings(() =>
    loadFilesWithIgnores(config, "/app/config"),
  );

  expect(value).toBe(files);
  expect(loadFiles).toHaveBeenCalledWith(config, "/app/config", expect.any(Function));
  expect(warn).toHaveBeenCalledWith('Failed to glob pattern "./tables/*.ts": Error: glob failure');
  expect(warnings).toEqual([
    {
      type: "filePatternGlobFailed",
      message: 'Failed to glob pattern "./tables/*.ts": Error: glob failure',
      context: { pattern: "./tables/*.ts", baseDir: "/app/config", error: "Error: glob failure" },
    },
  ]);
});

test("returns the fallback warning to each call that collects warnings, printing it once", async () => {
  using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  const config = { files: ["./tables/*.ts"] };
  const message =
    'No files matched "./tables/*.ts" relative to "/app/config"; falling back to process.cwd(). ' +
    "Update this config's file patterns to be relative to its own directory; this fallback will be removed in v3.";
  vi.mocked(loadFiles).mockImplementation((_config, baseDir, report) => {
    report({ kind: "cwdFallback", message, baseDir, patterns: ["./tables/*.ts"] });
    return { files: [], baseDir: "/cwd" };
  });

  const first = await collectWarnings(() => {
    loadFilesWithIgnores(config, "/app/config");
    loadFilesWithIgnores(config, "/app/config");
  });
  const second = await collectWarnings(() => loadFilesWithIgnores(config, "/app/config"));

  const warning = {
    type: "filePatternsCwdFallback",
    message,
    context: { baseDir: "/app/config", patterns: ["./tables/*.ts"] },
  };
  expect(first.warnings).toEqual([warning]);
  expect(second.warnings).toEqual([warning]);
  expect(warn.mock.calls).toEqual([[message]]);
});
