import { beforeEach, expect, test, vi } from "vitest";
import { collectWarnings, resetPrintedWarnings } from "#/cli/errors/warnings";
import { logger } from "#/cli/ui/logger";
import { loadFilesWithBaseDir as loadFiles } from "#/utils/file-loader";
import { loadFilesWithIgnores } from "./file-loader";

vi.mock("#/utils/file-loader", () => ({ loadFilesWithBaseDir: vi.fn() }));

beforeEach(() => {
  resetPrintedWarnings();
});

test("forwards file loading and warnings to the CLI logger, printing the cwd fallback once and returning it once to each call that collects warnings", async () => {
  using warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
  const config = { files: ["./tables/*.ts"], ignores: [] };
  const files = ["/app/tables/item.ts"];
  const globMessage = 'Failed to glob pattern "./tables/*.ts": Error: glob failure';
  const fallbackMessage =
    'No files matched "./tables/*.ts" relative to "/app/config"; falling back to process.cwd(). ' +
    "Update this config's file patterns to be relative to its own directory; this fallback will be removed in v3.";
  vi.mocked(loadFiles).mockImplementation((_config, baseDir, report) => {
    report({
      kind: "globFailed",
      message: globMessage,
      pattern: "./tables/*.ts",
      baseDir,
      error: "Error: glob failure",
    });
    report({ kind: "cwdFallback", message: fallbackMessage, baseDir, patterns: ["./tables/*.ts"] });
    return { files, baseDir };
  });

  const first = await collectWarnings(() => {
    loadFilesWithIgnores(config, "/app/config");
    return loadFilesWithIgnores(config, "/app/config");
  });
  const second = await collectWarnings(() => loadFilesWithIgnores(config, "/app/config"));

  const globWarning = {
    type: "filePatternGlobFailed",
    message: globMessage,
    context: { pattern: "./tables/*.ts", baseDir: "/app/config", error: "Error: glob failure" },
  };
  const fallbackWarning = {
    type: "filePatternsCwdFallback",
    message: fallbackMessage,
    context: { baseDir: "/app/config", patterns: ["./tables/*.ts"] },
  };
  expect(first.value).toBe(files);
  expect(loadFiles).toHaveBeenCalledWith(config, "/app/config", expect.any(Function));
  expect(first.warnings).toEqual([globWarning, fallbackWarning, globWarning]);
  expect(second.warnings).toEqual([globWarning, fallbackWarning]);
  expect(warn.mock.calls).toEqual([[globMessage], [fallbackMessage], [globMessage], [globMessage]]);
});
