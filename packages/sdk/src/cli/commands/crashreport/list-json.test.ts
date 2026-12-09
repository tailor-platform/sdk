import * as fs from "node:fs";
import { runCommand } from "@politty/zod";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { parseCrashReportConfig } from "#/cli/crashreport/config";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { listCommand } from "./list";
import { crashReportCommand } from ".";

vi.mock("#/cli/crashreport/config", () => ({
  parseCrashReportConfig: vi.fn(),
}));

describe("crashreport list --json", () => {
  let tmpDir: string;

  aroundEach(async (runTest) => {
    using tmp = tempDir("crash-report-list-json-test-");
    tmpDir = tmp.dir;
    vi.mocked(parseCrashReportConfig).mockReturnValue({
      localEnabled: true,
      remoteEnabled: false,
      localDir: tmpDir,
    });
    await runTest();
    vi.restoreAllMocks();
  });

  test("emits a parseable JSON array of crash report files", async () => {
    fs.writeFileSync(path.join(tmpDir, "2026-03-01T00-00-00.crash.log"), "report 1");
    fs.writeFileSync(path.join(tmpDir, "2026-03-02T00-00-00.crash.log"), "report 2");

    using stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(listCommand, ["--limit", "1"]);

    expect(stdout.output).not.toBe("");
    expect(JSON.parse(stdout.output)).toEqual([
      {
        file: "2026-03-02T00-00-00.crash.log",
        path: path.join(tmpDir, "2026-03-02T00-00-00.crash.log"),
      },
    ]);
    expect(stderr.output).toContain(
      "More results exist beyond --limit 1. Raise --limit to see more.",
    );
  });

  test.each([
    [
      "emits an empty JSON array when the crash report directory is unavailable",
      listCommand,
      (): string => "",
    ],
    [
      "honors logger jsonMode when parent command delegates without json args",
      crashReportCommand,
      (): string => "",
    ],
    [
      "emits an empty JSON array when the crash report directory does not exist",
      listCommand,
      (): string => path.join(tmpDir, "missing"),
    ],
    [
      "emits an empty JSON array when the crash report directory holds no reports",
      listCommand,
      (): string => tmpDir,
    ],
  ] as const)("%s", async (_label, command, localDir) => {
    vi.mocked(parseCrashReportConfig).mockReturnValue({
      localEnabled: false,
      remoteEnabled: false,
      localDir: localDir(),
    });

    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    await runCommand(command, []);

    expect(stdout.output).not.toBe("");
    expect(JSON.parse(stdout.output)).toEqual([]);
  });
});
