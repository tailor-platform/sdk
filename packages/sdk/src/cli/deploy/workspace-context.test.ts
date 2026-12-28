import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { aroundEach, describe, expect, test } from "vitest";
import {
  findSavedWorkspaceId,
  loadWorkspaceContext,
  saveWorkspaceContext,
} from "./workspace-context";

// Pin the ".tailor" dirname this file assumes, whatever other shared-worker
// test files leave TAILOR_BUILD_OUTPUT_DIR set to.
aroundEach(async (runTest) => {
  process.env.TAILOR_BUILD_OUTPUT_DIR = ".tailor";
  await runTest();
  delete process.env.TAILOR_BUILD_OUTPUT_DIR;
});

describe("workspace context", () => {
  test("persists and reloads a context for the current platform", async () => {
    const projectDirectory = tempDirForTest("tailor-sdk-workspace-context-");
    const configPath = join(projectDirectory, "tailor.config.ts");
    const context = {
      version: 1 as const,
      platformUrl: "https://api.tailor.tech",
      workspaceId: "11111111-1111-4111-8111-111111111111",
    };

    await saveWorkspaceContext(context, configPath);

    await expect(loadWorkspaceContext("https://api.tailor.tech", configPath)).resolves.toEqual(
      context,
    );
    await expect(
      readFile(join(projectDirectory, ".tailor", "tailor.config.ts.context.json"), "utf8"),
    ).resolves.toBe(`${JSON.stringify(context, null, 2)}\n`);
  });

  test("keeps contexts separate for configuration files in the same directory", async () => {
    const projectDirectory = tempDirForTest("tailor-sdk-workspace-context-");
    const firstConfigPath = join(projectDirectory, "first.config.ts");
    const secondConfigPath = join(projectDirectory, "second.config.ts");
    const firstContext = {
      version: 1 as const,
      platformUrl: "https://api.tailor.tech",
      workspaceId: "11111111-1111-4111-8111-111111111111",
    };
    const secondContext = {
      ...firstContext,
      workspaceId: "22222222-2222-4222-8222-222222222222",
    };

    await saveWorkspaceContext(firstContext, firstConfigPath);
    await saveWorkspaceContext(secondContext, secondConfigPath);

    await expect(loadWorkspaceContext("https://api.tailor.tech", firstConfigPath)).resolves.toEqual(
      firstContext,
    );
    await expect(
      loadWorkspaceContext("https://api.tailor.tech", secondConfigPath),
    ).resolves.toEqual(secondContext);
    await expect(readdir(join(projectDirectory, ".tailor"))).resolves.toEqual([
      "first.config.ts.context.json",
      "second.config.ts.context.json",
    ]);
  });

  test("does not reuse a context after the application ID changes", async () => {
    const projectDirectory = tempDirForTest("tailor-sdk-workspace-context-");
    const configPath = join(projectDirectory, "tailor.config.ts");
    const context = {
      version: 1 as const,
      platformUrl: "https://api.tailor.tech",
      workspaceId: "11111111-1111-4111-8111-111111111111",
    };

    await saveWorkspaceContext(context, configPath, "application-a");

    await expect(
      loadWorkspaceContext(context.platformUrl, configPath, "application-a"),
    ).resolves.toMatchObject({ ...context, applicationId: "application-a" });
    await expect(
      loadWorkspaceContext(context.platformUrl, configPath, "application-b"),
    ).resolves.toBeUndefined();
  });

  test.each([
    { name: "one config", saved: ["a"], expected: "a" },
    { name: "two configs that agree", saved: ["a", "a"], expected: "a" },
    { name: "two configs, one without a selection", saved: ["a", undefined], expected: "a" },
    { name: "two configs that differ", saved: ["a", "b"], expected: undefined },
    { name: "a config without a selection", saved: [undefined], expected: undefined },
    {
      name: "a selection on another Platform URL",
      saved: ["a"],
      platformUrl: "https://another.example.com",
      expected: undefined,
    },
  ])(
    "finds the one workspace saved for configs whose application IDs are unknown: $name",
    async ({ saved, platformUrl = "https://api.tailor.tech", expected }) => {
      const ids: Record<string, string> = {
        a: "11111111-1111-4111-8111-111111111111",
        b: "22222222-2222-4222-8222-222222222222",
      };
      const projectDirectory = tempDirForTest("tailor-sdk-workspace-context-");
      const configPaths = saved.map((_, index) => join(projectDirectory, `${index}.config.ts`));
      for (const [index, name] of saved.entries()) {
        const workspaceId = name && ids[name];
        if (!workspaceId) continue;
        const context = {
          version: 1 as const,
          platformUrl: "https://api.tailor.tech",
          workspaceId,
        };
        await saveWorkspaceContext(context, configPaths[index], "application-a");
      }

      await expect(findSavedWorkspaceId(platformUrl, configPaths)).resolves.toBe(
        expected && ids[expected],
      );
    },
  );

  test("does not rewrite an unchanged context", async () => {
    const projectDirectory = tempDirForTest("tailor-sdk-workspace-context-");
    const configPath = join(projectDirectory, "tailor.config.ts");
    const targetPath = join(projectDirectory, ".tailor", "tailor.config.ts.context.json");
    const context = {
      version: 1 as const,
      platformUrl: "https://api.tailor.tech",
      workspaceId: "11111111-1111-4111-8111-111111111111",
    };

    await saveWorkspaceContext(context, configPath, "application-a");
    const first = await stat(targetPath);
    await saveWorkspaceContext(context, configPath, "application-a");
    const second = await stat(targetPath);

    expect(second.ino).toBe(first.ino);
  });

  test("supports concurrent saves from the same process", async () => {
    const projectDirectory = tempDirForTest("tailor-sdk-workspace-context-");
    const configPath = join(projectDirectory, "tailor.config.ts");
    const context = {
      version: 1 as const,
      platformUrl: "https://api.tailor.tech",
      workspaceId: "11111111-1111-4111-8111-111111111111",
    };

    await expect(
      Promise.all(Array.from({ length: 20 }, () => saveWorkspaceContext(context, configPath))),
    ).resolves.toHaveLength(20);
    await expect(loadWorkspaceContext(context.platformUrl, configPath)).resolves.toEqual(context);
  });

  test("removes the temporary file when the atomic rename fails", async () => {
    const projectDirectory = tempDirForTest("tailor-sdk-workspace-context-");
    const configPath = join(projectDirectory, "tailor.config.ts");
    const stateDirectory = join(projectDirectory, ".tailor");
    const targetPath = join(stateDirectory, "tailor.config.ts.context.json");
    await mkdir(targetPath, { recursive: true });

    await expect(
      saveWorkspaceContext(
        {
          version: 1,
          platformUrl: "https://api.tailor.tech",
          workspaceId: "11111111-1111-4111-8111-111111111111",
        },
        configPath,
      ),
    ).rejects.toThrow(/rename/);
    await expect(readdir(stateDirectory)).resolves.toEqual(["tailor.config.ts.context.json"]);
  });

  test.each([
    ["an absolute", "first", "second", (root: string) => join(root, "shared")],
    ["a parent-relative", "first", "second", () => join("..", "shared")],
    ["an absolute nested", ".", "nested", (root: string) => join(root, "nested", "shared")],
  ])(
    "stores separate contexts in %s build output directory shared by configuration files in different directories",
    async (_kind, firstDirectory, secondDirectory, outputDirectory) => {
      const root = tempDirForTest("tailor-sdk-workspace-context-");
      process.env.TAILOR_BUILD_OUTPUT_DIR = outputDirectory(root);
      const firstConfigPath = join(root, firstDirectory, "tailor.config.ts");
      const secondConfigPath = join(root, secondDirectory, "tailor.config.ts");
      const firstContext = {
        version: 1 as const,
        platformUrl: "https://api.tailor.tech",
        workspaceId: "11111111-1111-4111-8111-111111111111",
      };
      const secondContext = {
        ...firstContext,
        workspaceId: "22222222-2222-4222-8222-222222222222",
      };

      await saveWorkspaceContext(firstContext, firstConfigPath);
      await saveWorkspaceContext(secondContext, secondConfigPath);

      await expect(
        loadWorkspaceContext("https://api.tailor.tech", firstConfigPath),
      ).resolves.toEqual(firstContext);
      await expect(
        loadWorkspaceContext("https://api.tailor.tech", secondConfigPath),
      ).resolves.toEqual(secondContext);
      await expect(
        readdir(resolve(root, firstDirectory, outputDirectory(root))),
      ).resolves.toHaveLength(2);
    },
  );

  test.each([
    ["missing", undefined],
    ["malformed", "not json"],
    ["stale schema", JSON.stringify({ version: 1 })],
    [
      "another platform",
      JSON.stringify({
        version: 1,
        platformUrl: "https://another.example.com",
        workspaceId: "11111111-1111-4111-8111-111111111111",
      }),
    ],
  ])("rejects %s context", async (_name, contents) => {
    const projectDirectory = tempDirForTest("tailor-sdk-workspace-context-");
    const configPath = join(projectDirectory, "tailor.config.ts");
    if (contents !== undefined) {
      const stateDirectory = join(projectDirectory, ".tailor");
      await mkdir(stateDirectory, { recursive: true });
      await writeFile(join(stateDirectory, "tailor.config.ts.context.json"), contents);
    }

    await expect(
      loadWorkspaceContext("https://api.tailor.tech", configPath),
    ).resolves.toBeUndefined();
  });
});
