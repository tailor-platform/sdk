import { runCommand } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { generateCommand } from "#/cli/commands/generate/index";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { logger } from "#/cli/ui/logger";

const mocks = vi.hoisted(() => ({
  generate: vi.fn(),
  initTelemetry: vi.fn(),
}));

vi.mock("#/cli/commands/generate/service", () => ({ generate: mocks.generate }));
vi.mock("#/cli/telemetry/index", () => ({ initTelemetry: mocks.initTelemetry }));

describe("generateCommand", () => {
  test.each([
    {
      name: "leaves the config path to the default lookup when TAILOR_CONFIG_PATH is unset",
      env: {},
      args: [],
      configPath: undefined,
    },
    {
      name: "reads the config path from TAILOR_CONFIG_PATH",
      env: { TAILOR_CONFIG_PATH: "env/tailor.config.ts" },
      args: [],
      configPath: "env/tailor.config.ts",
    },
    {
      name: "prefers --config over TAILOR_CONFIG_PATH",
      env: { TAILOR_CONFIG_PATH: "env/tailor.config.ts" },
      args: ["--config", "flag/tailor.config.ts"],
      configPath: "flag/tailor.config.ts",
    },
  ])("$name, and prints nothing on stdout without --json", async ({ env, args, configPath }) => {
    using _json = jsonMode(false);
    using out = vi.spyOn(logger, "out").mockImplementation(() => {});
    mocks.generate.mockResolvedValue({
      typeDefinitions: { written: true, path: "tailor.d.ts" },
      files: [],
    });
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    try {
      await runCommand(generateCommand, args);
    } finally {
      vi.unstubAllEnvs();
    }

    expect(mocks.generate).toHaveBeenCalledWith({ configPath, onProgress: expect.any(Function) });
    expect(out).not.toHaveBeenCalled();
  });
});
