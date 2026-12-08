import * as fs from "node:fs";
import { runCommand } from "@politty/zod";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import open from "open";
import * as path from "pathe";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { loadConfigFile } from "#/cli/config/config-loader";
import { loadConsoleBaseUrl } from "#/cli/platform/context";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { brandedDefault } from "#/cli/test-helpers/workspace-config";
import { openCommand } from "./open";
import type * as ConfigLoader from "#/cli/config/config-loader";
import type { ChildProcess } from "node:child_process";

vi.mock("open", () => ({
  default: vi.fn(),
}));

vi.mock(import("#/cli/config/config-loader"), async (importOriginal) => {
  const actual = await importOriginal();
  return { ...actual, loadConfigFile: vi.fn(actual.loadConfigFile) };
});

vi.mock("#/cli/platform/context", async (importOriginal) => ({
  ...(await importOriginal()),
  loadConsoleBaseUrl: vi.fn(),
}));

async function writeWorkspaceConfig(apps: string): Promise<string> {
  const dir = tempDirForTest("tailor-open-");
  const configPath = path.join(dir, "tailor.config.ts");
  fs.writeFileSync(
    configPath,
    brandedDefault("workspace-config", `{ db: { "main-db": { files: [] } }, apps: ${apps} }`),
  );
  const actual = await vi.importActual<typeof ConfigLoader>("#/cli/config/config-loader");
  vi.mocked(loadConfigFile).mockImplementation(actual.loadConfigFile);
  return configPath;
}

describe("open --json", () => {
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    deps = fakeCliDeps({ workspaceId: "12345678-1234-4abc-8def-123456789012" });
    vi.mocked(loadConsoleBaseUrl).mockResolvedValue("https://console.tailor.tech");
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      config: { name: "my-app" },
      plugins: [],
    } as unknown as Awaited<ReturnType<typeof loadConfigFile>>);
    vi.mocked(open).mockResolvedValue({} as ChildProcess);

    await runTest();
  });

  test.each([
    ["the browser opens", () => vi.mocked(open).mockResolvedValue({} as ChildProcess), true],
    [
      "opening the browser fails",
      () => vi.mocked(open).mockRejectedValue(new Error("browser unavailable")),
      false,
    ],
  ])("emits a parseable JSON object when %s", async (_desc, setupMock, opened) => {
    setupMock();

    using stdout = captureStdout();
    using _stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    using _json = jsonMode();

    await runCommand(openCommand, [], { deps });

    expect(JSON.parse(stdout.output)).toEqual({
      consoleUrl:
        "https://console.tailor.tech/workspaces/12345678-1234-4abc-8def-123456789012/services/applications/my-app",
      workspaceId: "12345678-1234-4abc-8def-123456789012",
      applicationName: "my-app",
      opened,
    });
  });

  test("uses the console URL resolved from the selected profile", async () => {
    vi.mocked(loadConsoleBaseUrl).mockResolvedValue("https://console.dev.tailor.tech");

    using stdout = captureStdout();
    using _stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    using _json = jsonMode();

    await runCommand(openCommand, ["--profile", "dev"], { deps });

    expect(JSON.parse(stdout.output)).toEqual({
      consoleUrl:
        "https://console.dev.tailor.tech/workspaces/12345678-1234-4abc-8def-123456789012/services/applications/my-app",
      workspaceId: "12345678-1234-4abc-8def-123456789012",
      applicationName: "my-app",
      opened: true,
    });
    expect(loadConsoleBaseUrl).toHaveBeenCalledWith({ profile: "dev" });
  });

  test("allows a missing profile when the workspace ID is overridden", async () => {
    using _stdout = captureStdout();
    using _stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    await runCommand(
      openCommand,
      ["--profile", "missing", "--workspace-id", "12345678-1234-4abc-8def-123456789012"],
      { deps },
    );

    expect(loadConsoleBaseUrl).toHaveBeenCalledWith({
      profile: "missing",
      allowMissingProfile: true,
    });
  });

  test("opens the application list of the workspace when the config defines several applications", async () => {
    const configPath = await writeWorkspaceConfig(
      `{ shop: { db: ["main-db"] }, backoffice: { db: ["main-db"] } }`,
    );
    using stdout = captureStdout();
    using _stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    using _json = jsonMode();

    await runCommand(openCommand, ["--config", configPath], { deps });

    expect(JSON.parse(stdout.output)).toEqual({
      consoleUrl:
        "https://console.tailor.tech/workspaces/12345678-1234-4abc-8def-123456789012/services/applications",
      workspaceId: "12345678-1234-4abc-8def-123456789012",
      opened: true,
    });
  });

  test("opens the application --app names", async () => {
    const configPath = await writeWorkspaceConfig(
      `{ shop: { db: ["main-db"] }, backoffice: { db: ["main-db"] } }`,
    );
    using stdout = captureStdout();
    using _stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    using _json = jsonMode();

    await runCommand(openCommand, ["--config", configPath, "--app", "backoffice"], { deps });

    expect(JSON.parse(stdout.output)).toEqual({
      consoleUrl:
        "https://console.tailor.tech/workspaces/12345678-1234-4abc-8def-123456789012/services/applications/backoffice",
      workspaceId: "12345678-1234-4abc-8def-123456789012",
      applicationName: "backoffice",
      opened: true,
    });
  });
});
