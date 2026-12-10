import { writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { assert, describe, expect, test } from "vitest";
import { tailorRuntime } from "./index";
import type { createEnvironmentPlugin } from "./plugin";
import type { Plugin, ViteUserConfig } from "vitest/config";

type EnvironmentPlugin = ReturnType<typeof createEnvironmentPlugin>;

function isEnvironmentPlugin(plugin: Plugin | undefined): plugin is EnvironmentPlugin {
  return plugin?.name === "tailor-runtime-environment";
}

async function applyConfig(plugins: Plugin[], userConfig: ViteUserConfig): Promise<ViteUserConfig> {
  const envPlugin = plugins[1];
  assert(isEnvironmentPlugin(envPlugin));
  return envPlugin.config(userConfig);
}

describe("tailorRuntime", () => {
  const ENV_VAR = "__TAILOR_RUNTIME_CONFIG";

  const configEnvOf = (test: ViteUserConfig["test"]): string | undefined => test?.env?.[ENV_VAR];

  test("returns the block plugin and the environment plugin in order", () => {
    const plugins = tailorRuntime();
    expect(plugins).toHaveLength(2);
    expect(plugins[0]?.name).toBe("tailor-runtime-block-node");
    expect(plugins[1]?.name).toBe("tailor-runtime-environment");
  });

  test("forwards options.config to the environment plugin (seeds the test env)", async () => {
    using tmp = tempDir("tailor-runtime-index-");
    const root = tmp.dir;
    writeFileSync(
      join(root, "tailor.config.ts"),
      `export default { name: "app", defaultDateRepresentation: "temporal" as const };\n`,
    );
    const userConfig: ViteUserConfig = { root, test: { environment: "tailor-runtime" } };
    await applyConfig(tailorRuntime({ config: "./tailor.config.ts" }), userConfig);

    expect(isAbsolute(configEnvOf(userConfig.test) ?? "")).toBe(true);
    expect(configEnvOf(userConfig.test)).toMatch(/tailor\.config\.ts$/);
    expect(userConfig.test?.env?.__TAILOR_RUNTIME_DATE_DEFAULT).toBe("temporal");
  });

  test("does not set the env var when options is omitted", async () => {
    const userConfig: ViteUserConfig = { test: { environment: "tailor-runtime" } };
    await applyConfig(tailorRuntime(), userConfig);

    expect(configEnvOf(userConfig.test)).toBeUndefined();
  });

  test("environment plugin merges its setup file (so it composes with tailorRuntime() entry)", async () => {
    const merged = await applyConfig(tailorRuntime(), { test: { environment: "tailor-runtime" } });

    expect(merged.test?.setupFiles).toHaveLength(1);
    expect(merged.test?.setupFiles?.[0]).toMatch(/setup\.mjs$/);
  });
});
