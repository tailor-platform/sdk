import { describe, expect, test, vi } from "vitest";
import { createEnvironmentPlugin } from "./plugin";
import type * as NodeModule from "node:module";
import type { ViteUserConfig } from "vitest/config";

// The plugin reads the resolved Vitest peer's major once and caches it, so the
// Vitest 4 branch needs its own module registry — hence a separate file rather
// than a case inside plugin.test.ts, which exercises the installed Vitest 5.
vi.mock("node:module", async () => {
  const actual = await vi.importActual<typeof NodeModule>("node:module");
  return {
    ...actual,
    createRequire: (url: string | URL) => {
      const require = actual.createRequire(url);
      return Object.assign(
        (id: string) => (id === "vitest/package.json" ? { version: "4.1.11" } : require(id)),
        require,
      );
    },
  };
});

describe("createEnvironmentPlugin under Vitest 4", () => {
  const projectTestOf = (userConfig: ViteUserConfig, index: number) => {
    const project = userConfig.test?.projects?.[index];
    return typeof project === "object" && !(project instanceof Promise) ? project.test : undefined;
  };

  test("leaves a project that omits `extends` on its own environment", async () => {
    // Vitest 4 only inherits the declaring config's settings into a project
    // that opts in with `extends: true`. Rewriting a project that merely
    // omits `extends` would move an existing Node project onto tailor-runtime
    // and break its use of `Buffer` and other Node globals.
    const plugin = createEnvironmentPlugin();
    const userConfig: ViteUserConfig = {
      test: {
        environment: "tailor-runtime",
        projects: [{ test: { name: "omits-extends" } }],
      },
    };
    await plugin.config(userConfig);

    expect(projectTestOf(userConfig, 0)!.environment).toBeUndefined();
    expect(projectTestOf(userConfig, 0)!.setupFiles).toBeUndefined();
  });

  test("still rewrites a project that opts in with `extends: true`", async () => {
    const plugin = createEnvironmentPlugin();
    const userConfig: ViteUserConfig = {
      test: {
        environment: "tailor-runtime",
        projects: [{ test: { name: "opts-in" }, extends: true }],
      },
    };
    await plugin.config(userConfig);

    expect(projectTestOf(userConfig, 0)!.environment).toMatch(/environment\.mjs$/);
    expect(projectTestOf(userConfig, 0)!.setupFiles).toEqual([
      expect.stringMatching(/setup\.mjs$/),
    ]);
  });

  test("still rewrites a project that names tailor-runtime explicitly", async () => {
    const plugin = createEnvironmentPlugin();
    const userConfig: ViteUserConfig = {
      test: { projects: [{ test: { name: "explicit", environment: "tailor-runtime" } }] },
    };
    await plugin.config(userConfig);

    expect(projectTestOf(userConfig, 0)!.environment).toMatch(/environment\.mjs$/);
  });
});
