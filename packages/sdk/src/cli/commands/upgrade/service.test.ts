import { aroundEach, describe, expect, test, vi } from "vitest";
import { omitUndefined } from "#/utils/omit-undefined";
import type * as LoggerModule from "#/cli/ui/logger";
import type { RunOutput } from "./types";
import type { SpawnSyncReturns } from "node:child_process";

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
  styles: {
    success: (s: string) => s,
    error: (s: string) => s,
    warning: (s: string) => s,
    info: (s: string) => s,
    dim: (s: string) => s,
    bold: (s: string) => s,
    highlight: (s: string) => s,
    path: (s: string) => s,
  },
}));

vi.mock("./version-detector", () => ({
  detectInstalledVersion: vi.fn(),
}));

vi.mock("node:child_process", () => ({
  spawnSync: vi.fn(),
}));

function makeOutput(overrides: Partial<RunOutput> = {}): RunOutput {
  return {
    codemodsApplied: 0,
    codemodsSkipped: 0,
    filesModified: [],
    warnings: [],
    errors: [],
    llmReviews: [],
    ...overrides,
  };
}

function makeSpawnSyncResult(
  overrides: Partial<SpawnSyncReturns<string>> = {},
): SpawnSyncReturns<string> {
  return omitUndefined({
    stdout: JSON.stringify(makeOutput()),
    stderr: "",
    status: 0,
    signal: null,
    pid: 0,
    output: [],
    error: undefined,
    ...overrides,
  });
}

async function setupUpgrade(version: string | null) {
  const { detectInstalledVersion } = await import("./version-detector");
  vi.mocked(detectInstalledVersion).mockResolvedValue(version);
  return (await import("./service")).upgrade;
}

describe("upgrade service", () => {
  aroundEach(async (runTest) => {
    await runTest();
    vi.restoreAllMocks();
  });

  test("should throw CLIError when SDK version is not detected", async () => {
    const upgrade = await setupUpgrade(null);

    await expect(upgrade({ from: "1.33.0", dryRun: false, path: "/test" })).rejects.toThrow(
      "Could not detect installed @tailor-platform/sdk version",
    );
  });

  test("should invoke sdk-codemod with correct arguments", async () => {
    const upgrade = await setupUpgrade("2.0.0");
    const { spawnSync } = await import("node:child_process");
    vi.mocked(spawnSync).mockReturnValue(makeSpawnSyncResult());

    await upgrade({ from: "1.33.0", dryRun: false, path: "/test" });

    const expectedNpx = process.platform === "win32" ? "npx.cmd" : "npx";
    expect(spawnSync).toHaveBeenCalledWith(
      expectedNpx,
      expect.arrayContaining([
        "@tailor-platform/sdk-codemod@latest",
        "--from",
        "1.33.0",
        "--to",
        "2.0.0",
        "--target",
        "/test",
      ]),
      expect.objectContaining({ encoding: "utf-8" }),
    );
  });

  test("should pass --dry-run to sdk-codemod", async () => {
    const upgrade = await setupUpgrade("2.0.0");
    const { spawnSync } = await import("node:child_process");
    vi.mocked(spawnSync).mockReturnValue(makeSpawnSyncResult());

    await upgrade({ from: "1.33.0", dryRun: true, path: "/test" });

    const expectedNpx = process.platform === "win32" ? "npx.cmd" : "npx";
    expect(spawnSync).toHaveBeenCalledWith(
      expectedNpx,
      expect.arrayContaining(["--dry-run"]),
      expect.anything(),
    );
  });

  test("should display summary from sdk-codemod output", async () => {
    const upgrade = await setupUpgrade("2.0.0");
    const { spawnSync } = await import("node:child_process");
    vi.mocked(spawnSync).mockReturnValue(
      makeSpawnSyncResult({
        stdout: JSON.stringify(
          makeOutput({ codemodsApplied: 1, filesModified: ["/test/config.ts"] }),
        ),
      }),
    );

    await upgrade({ from: "1.33.0", dryRun: false, path: "/test" });

    const infoCalls = vi.mocked(logger.info).mock.calls.map((c) => c[0]);
    expect(infoCalls.some((c) => c.includes("1 applied"))).toBe(true);
  });

  test.each([
    [false, "Deleted files (1):"],
    [true, "Files that would be deleted (1):"],
  ])("should list the files the codemods deleted (dry run: %s)", async (dryRun, heading) => {
    const upgrade = await setupUpgrade("2.0.0");
    const { spawnSync } = await import("node:child_process");
    vi.mocked(spawnSync).mockReturnValue(
      makeSpawnSyncResult({
        stdout: JSON.stringify(makeOutput({ filesDeleted: ["/test/apps/a/tailor.config.ts"] })),
      }),
    );

    await upgrade({ from: "1.33.0", dryRun, path: "/test" });

    expect(vi.mocked(logger.info).mock.calls.map((c) => c[0])).toContain(heading);
    expect(vi.mocked(logger.log).mock.calls.map((c) => c[0])).toContain(
      "  /test/apps/a/tailor.config.ts",
    );
  });

  test("should keep the changes left for review in the result it prints", async () => {
    const upgrade = await setupUpgrade("2.0.0");
    const { spawnSync } = await import("node:child_process");
    const llmReviews = [
      {
        codemodId: "v2/example",
        prompt: "Migrate the example.",
        files: ["src/a.ts"],
        findings: [{ file: "src/a.ts", line: 3, message: "Uses the example.", excerpt: "a()" }],
      },
    ];
    vi.mocked(spawnSync).mockReturnValue(
      makeSpawnSyncResult({ stdout: JSON.stringify(makeOutput({ llmReviews })) }),
    );

    await upgrade({ from: "1.33.0", dryRun: true, path: "/test" });

    expect(logger.out).toHaveBeenCalledWith(expect.objectContaining({ llmReviews }));
  });

  test("should throw CLIError when sdk-codemod returns errors", async () => {
    const upgrade = await setupUpgrade("2.0.0");
    const { spawnSync } = await import("node:child_process");
    vi.mocked(spawnSync).mockReturnValue(
      makeSpawnSyncResult({
        stdout: JSON.stringify(
          makeOutput({ errors: [{ codemodId: "test/fail", message: "transform failed" }] }),
        ),
        status: 1,
      }),
    );

    await expect(upgrade({ from: "1.33.0", dryRun: false, path: "/test" })).rejects.toThrow(
      "Upgrade completed with 1 error(s)",
    );
  });

  test("should throw CLIError when spawning fails", async () => {
    const upgrade = await setupUpgrade("2.0.0");
    const { spawnSync } = await import("node:child_process");
    vi.mocked(spawnSync).mockReturnValue(
      makeSpawnSyncResult({ stdout: "", status: null, error: new Error("ENOENT") }),
    );

    await expect(upgrade({ from: "1.33.0", dryRun: false, path: "/test" })).rejects.toThrow(
      "Failed to run @tailor-platform/sdk-codemod",
    );
  });

  test("should forward captured stderr to process.stderr in the success path", async () => {
    const upgrade = await setupUpgrade("2.0.0");
    const { spawnSync } = await import("node:child_process");
    const stderrPayload = "Running: define-generators-to-plugins\n  1 file(s) modified\n";
    vi.mocked(spawnSync).mockReturnValue(
      makeSpawnSyncResult({
        stdout: JSON.stringify(
          makeOutput({ codemodsApplied: 1, filesModified: ["/test/config.ts"] }),
        ),
        stderr: stderrPayload,
      }),
    );
    using stderrWrite = vi.spyOn(process.stderr, "write").mockReturnValue(true);

    await upgrade({ from: "1.33.0", dryRun: true, path: "/test" });

    expect(stderrWrite).toHaveBeenCalledWith(stderrPayload);
  });

  test("should throw CLIError when stdout is not valid JSON", async () => {
    const upgrade = await setupUpgrade("2.0.0");
    const { spawnSync } = await import("node:child_process");
    vi.mocked(spawnSync).mockReturnValue(makeSpawnSyncResult({ stdout: "not json" }));

    await expect(upgrade({ from: "1.33.0", dryRun: false, path: "/test" })).rejects.toThrow(
      "Failed to parse output",
    );
  });
});
