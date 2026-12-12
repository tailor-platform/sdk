import * as fs from "node:fs";
import * as path from "pathe";
import { describe, expect, test, vi } from "vitest";
import { generateCommand } from "#/cli/commands/generate/index";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { runCliCommand } from "#/cli/test-helpers/run-cli-command";
import { tempCwd } from "#/cli/test-helpers/temp-cwd";
import { logger } from "#/cli/ui/logger";

const CONFIG_SOURCE = `export default { name: "app" };\n`;

const PLUGIN_CONFIG_SOURCE = `export default { name: "app" };
export const plugins = [
  {
    id: "test-output",
    description: "Writes a file to a relative path",
    onTailorDBReady: (ctx) => ({
      files: [
        { path: \`\${ctx.baseDir}/base.txt\`, content: "base" },
        { path: "./generated/cwd.txt", content: process.cwd() },
        { path: "./generated/kept.txt", content: "new", skipIfExists: true },
      ],
    }),
  },
];
`;

describe("generate config discovery", () => {
  test.each([
    {
      name: "uses the parent directory's config when the current directory has none",
      configs: ["tailor.config.ts"],
      args: [],
      env: {},
      used: "tailor.config.ts",
    },
    {
      name: "uses the parent directory's config when TAILOR_CONFIG_PATH is empty",
      configs: ["tailor.config.ts"],
      args: [],
      env: { TAILOR_CONFIG_PATH: "" },
      used: "tailor.config.ts",
    },
    {
      name: "uses the parent directory's config when --config is empty",
      configs: ["tailor.config.ts"],
      args: ["--config", ""],
      env: {},
      used: "tailor.config.ts",
    },
    {
      name: "prefers the current directory's config over the parent's",
      configs: ["tailor.config.ts", "sub/tailor.config.ts"],
      args: [],
      env: {},
      used: "sub/tailor.config.ts",
    },
    {
      name: "uses --config over the current directory's config",
      configs: ["tailor.config.ts", "sub/tailor.config.ts"],
      args: ["--config", "../tailor.config.ts"],
      env: {},
      used: "tailor.config.ts",
    },
    {
      name: "uses TAILOR_CONFIG_PATH over the current directory's config",
      configs: ["tailor.config.ts", "sub/tailor.config.ts"],
      args: [],
      env: { TAILOR_CONFIG_PATH: "../tailor.config.ts" },
      used: "tailor.config.ts",
    },
  ])("$name", async ({ configs, args, env, used }) => {
    using tmp = tempCwd("tailor-config-discovery-");
    fs.mkdirSync(path.join(tmp.dir, "sub"));
    for (const config of configs) fs.writeFileSync(path.join(tmp.dir, config), CONFIG_SOURCE);
    process.chdir(path.join(tmp.dir, "sub"));
    vi.stubEnv("TAILOR_CONFIG_PATH", undefined);
    vi.stubEnv("TAILOR_DTS_PATH", undefined);
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);

    try {
      const result = await runCliCommand(generateCommand, args);
      expect(result.error).toBeUndefined();
    } finally {
      vi.unstubAllEnvs();
    }

    const writtenTypes = configs
      .map((config) => path.join(path.dirname(config), "tailor.d.ts"))
      .filter((dts) => fs.existsSync(path.join(tmp.dir, dts)));
    expect(writtenTypes).toEqual([path.join(path.dirname(used), "tailor.d.ts")]);
  });

  test.each([
    { name: "found in a parent directory", cwd: "app/sub", args: [] },
    {
      name: "given with --config from another directory",
      cwd: "other",
      args: ["--config", "../app/tailor.config.ts"],
    },
  ])(
    "resolves plugin output paths without changing the working directory when the config is $name, and prints them under JSON output",
    async ({ cwd, args }) => {
      using tmp = tempCwd("tailor-config-discovery-");
      const appDir = path.join(tmp.dir, "app");
      fs.mkdirSync(path.join(appDir, "sub"), { recursive: true });
      fs.mkdirSync(path.join(tmp.dir, "other"));
      fs.writeFileSync(path.join(appDir, "tailor.config.ts"), PLUGIN_CONFIG_SOURCE);
      fs.mkdirSync(path.join(appDir, "generated"));
      fs.writeFileSync(path.join(appDir, "generated", "kept.txt"), "old");
      const invocationDir = path.join(tmp.dir, cwd);
      process.chdir(invocationDir);
      vi.stubEnv("TAILOR_CONFIG_PATH", undefined);
      vi.stubEnv("TAILOR_DTS_PATH", undefined);
      vi.stubEnv("TAILOR_BUILD_OUTPUT_DIR", ".tailor");
      using _json = jsonMode();
      using out = vi.spyOn(logger, "out").mockImplementation(() => {});

      try {
        const result = await runCliCommand(generateCommand, [...args, "--json"]);
        expect(result.error).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
      }

      const baseFile = path.join(".tailor", "generated", "test-output", "base.txt");
      expect(out.mock.calls).toEqual([
        [
          {
            typeDefinitions: { written: true, path: path.join(appDir, "tailor.d.ts") },
            files: [
              {
                plugin: "test-output",
                path: path.join(invocationDir, baseFile),
                written: true,
              },
              {
                plugin: "test-output",
                path: path.join(appDir, "generated", "cwd.txt"),
                written: true,
              },
              {
                plugin: "test-output",
                path: path.join(appDir, "generated", "kept.txt"),
                written: false,
              },
            ],
          },
        ],
      ]);
      expect(fs.readFileSync(path.join(invocationDir, baseFile), "utf-8")).toBe("base");
      expect(fs.existsSync(path.join(appDir, baseFile))).toBe(false);
      expect(fs.readFileSync(path.join(appDir, "generated", "cwd.txt"), "utf-8")).toBe(
        invocationDir,
      );
      expect(fs.readFileSync(path.join(appDir, "generated", "kept.txt"), "utf-8")).toBe("old");
      expect(fs.existsSync(path.join(invocationDir, "generated"))).toBe(false);
    },
  );
});
