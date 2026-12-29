import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { expect, test } from "vitest";
import {
  builtSdkDiagnostics,
  importBundleMain,
  linkSdk,
} from "#/cli/test-helpers/consumer-project";
import { runWithTsHook } from "#/cli/test-helpers/ts-hook-child";
import { assertDefined } from "#/utils/assert";
import { injectMocks, mockTailordb } from "#/vitest/mock";

const CUSTOM_PLUGIN_DOC = path.resolve(import.meta.dirname, "../../docs/plugin/custom.md");

/**
 * Read the files of the soft-delete example, each of which starts with a `// <path>.ts` line.
 * @returns File contents by path relative to the app
 */
function softDeleteExample(): Record<string, string> {
  const doc = fs.readFileSync(CUSTOM_PLUGIN_DOC, "utf8");
  const section = doc.split("### Definition-time Plugin (Soft Delete)\n")[1]?.split("\n### ")[0];
  const code = [
    ...assertDefined(section, "soft-delete section").matchAll(/```typescript\n(.*?)```/gs),
  ]
    .map(([, block]) => block)
    .join("");
  return Object.fromEntries(
    code.split(/^(?=\/\/ \S+\.ts$)/m).map((file) => {
      const nameEnd = file.indexOf("\n");
      return [file.slice("// ".length, nameEnd), file.slice(nameEnd + 1)];
    }),
  );
}

test(
  "the soft-delete plugin of the docs type-checks, generates, and archives a deleted record",
  { timeout: 60_000 },
  async () => {
    const { "tailor.config.ts": plugins, ...example } = softDeleteExample();
    const files: Record<string, string> = {
      ...example,
      "tailor.config.ts": `import { defineConfig } from "@tailor-platform/sdk";
export default defineConfig({ name: "docs", db: { main: { files: ["tailordb/*.ts"] } } });
${plugins}`,
    };
    expect(Object.keys(files)).toEqual([
      "plugins/soft-delete/index.ts",
      "plugins/soft-delete/executors/on-delete.ts",
      "tailordb/customer.ts",
      "tailor.config.ts",
    ]);
    expect(builtSdkDiagnostics(files)).toEqual([]);

    using app = tempDir("docs-example-");
    linkSdk(app.dir);
    for (const [file, content] of Object.entries(files)) {
      const filePath = path.join(app.dir, file);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      fs.writeFileSync(filePath, content);
    }
    const executors = runWithTsHook(
      `
    const { loadConfigFile } = await import("#/cli/config/config-loader");
    const { defineConfigFileServices } = await import("#/cli/config/config-file");
    const { createGenerationManager } = await import("#/cli/commands/generate/service");
    const { loadApplication } = await import("#/cli/services/application");
    const loaded = await loadConfigFile("tailor.config.ts");
    const { config } = loaded;
    const generated = await defineConfigFileServices(loaded);
    await createGenerationManager({
      configServices: generated.services,
      config,
      pluginManager: generated.pluginManager,
    }).generate();
    const { pluginManager } = await defineConfigFileServices(loaded);
    const { bundledScripts } = await loadApplication({ config, pluginManager });
    console.log(JSON.stringify(Object.fromEntries(bundledScripts.executors)));
    `,
      app.dir,
    ) as Record<string, string>;
    const main = await importBundleMain({
      dir: app.dir,
      code: assertDefined(executors["main-customer-on-delete"], "plugin executor bundle"),
    });

    using _mocks = injectMocks(globalThis);
    using db = mockTailordb();
    await main({ oldRecord: { id: "customer-1", name: "Ada" }, actor: { id: "user-1" } });

    expect(db.executedQueries).toEqual([
      {
        query: expect.stringMatching(/^insert into "DeletedCustomer" /),
        params: ["customer-1", '{"id":"customer-1","name":"Ada"}', expect.any(Date), "user-1"],
      },
    ]);
  },
);
