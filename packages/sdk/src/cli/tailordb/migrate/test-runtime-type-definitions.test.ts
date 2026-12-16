import * as path from "pathe";
import { expect, test, vi } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { logger } from "#/cli/ui/logger";

const loadConfigFileNamespaces = vi.hoisted(() => vi.fn());
vi.mock(import("#/cli/tailordb/tailordb-namespaces"), async (original) => ({
  ...(await original()),
  loadConfigFileNamespaces,
}));

import { createMigrationTestDependencies } from "./test-runtime";

test("prints the type definitions that loading the config generated", async () => {
  using _logger = silenceLogger("success", "newline");
  const configPath = path.resolve("tailor.config.ts");
  loadConfigFileNamespaces.mockResolvedValue({
    loaded: { kind: "config", config: { name: "app", path: configPath, db: {} }, plugins: [] },
    services: { tailorDBServices: [] },
    namespaces: [],
    typeDefinitions: { written: true, path: path.resolve("tailor.d.ts") },
  });

  await expect(
    createMigrationTestDependencies(fakeCliDeps()).prepare({ configPath, data: "none" } as never),
  ).rejects.toMatchObject({ code: "MIGRATION_CONFIG_NOT_FOUND" });

  expect(logger.success).toHaveBeenCalledExactlyOnceWith(
    "Generated type definitions: tailor.d.ts",
    {
      mode: "plain",
    },
  );
});
