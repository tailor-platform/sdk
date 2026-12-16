import { describe, expect, test, vi } from "vitest";
import { loadConfigFileNamespaces, loadTailorDBNamespaces } from "./tailordb-namespaces";

const config = { name: "app", path: "/proj/tailor.config.ts" };
const typeDefinitions = { written: true, path: "/proj/tailor.d.ts" };

vi.mock("#/cli/config/config-loader", () => ({
  loadConfig: async () => ({ config, plugins: [] }),
  loadConfigFile: async () => ({ kind: "config", config, plugins: [] }),
}));
vi.mock("#/cli/generate/type-generator", () => ({
  generateUserTypes: async () => typeDefinitions,
}));
vi.mock("#/cli/services/application", () => ({
  defineApplication: () => ({
    tailorDBServices: [
      {
        namespace: "main-db",
        types: {},
        typeSourceInfo: {},
        pluginAttachments: new Map(),
        loadTypes: async () => ({}),
        processNamespacePlugins: async () => {},
      },
    ],
  }),
}));

describe("loadTailorDBNamespaces", () => {
  test("reports a namespace the config does not own as TAILORDB_NAMESPACE_NOT_FOUND", async () => {
    await expect(loadTailorDBNamespaces({ namespaces: ["other-db"] })).rejects.toMatchObject({
      code: "TAILORDB_NAMESPACE_NOT_FOUND",
      message:
        'TailorDB namespace "other-db" not found in local config.db. Available owned namespaces: main-db',
      context: { namespaces: ["other-db"], available: ["main-db"] },
    });
  });

  test("returns the type definitions it generated", async () => {
    await expect(loadTailorDBNamespaces({ namespaces: [] })).resolves.toMatchObject({
      typeDefinitions,
    });
  });
});

describe("loadConfigFileNamespaces", () => {
  test("returns the type definitions it generated for a defineConfig() config", async () => {
    await expect(loadConfigFileNamespaces()).resolves.toMatchObject({ typeDefinitions });
  });
});
