import * as fs from "node:fs";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { beforeEach, describe, expect, test } from "vitest";
import { discoverTab } from "./discover-tab";
import { DEFAULT_TABS } from "./serve";

const SPEC = { id: "fake", title: "Fake", packageName: "@scope/sdk-plugin-fake" };

let project: string;

beforeEach(() => {
  project = tempDirForTest("tailor-studio-");
});

function install(packageJson: Record<string, unknown>, files: Record<string, string> = {}) {
  const dir = path.join(project, "node_modules", SPEC.packageName);
  fs.mkdirSync(path.join(dir, "dist"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "package.json"),
    JSON.stringify({
      name: SPEC.packageName,
      version: "1.0.0",
      type: "module",
      exports: { ".": { default: "./dist/index.js" } },
      ...packageJson,
    }),
  );
  fs.writeFileSync(path.join(dir, "dist", "index.js"), "export {};\n");
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content);
  }
}

describe("discoverTab", () => {
  test("reports not-installed with the install command when the package is absent", async () => {
    expect(await discoverTab(SPEC, project)).toEqual({
      id: "fake",
      title: "Fake",
      state: "not-installed",
      installCommand: "pnpm add -D @scope/sdk-plugin-fake",
    });
  });

  test("reports no-ui-support when the installed version declares no UI", async () => {
    install({});
    expect(await discoverTab(SPEC, project)).toEqual({
      id: "fake",
      title: "Fake",
      state: "no-ui-support",
    });
  });

  test("mounts the handler exported by the declared entry", async () => {
    install(
      { tailorUi: { id: "fake", title: "Fake", kind: "module", entry: "./dist/ui.js" } },
      { "dist/ui.js": 'export default () => new Response("from plugin");\n' },
    );
    const tab = await discoverTab(SPEC, project);
    if (tab.state !== "mounted") throw new Error(`unexpected state ${tab.state}`);
    const res = await tab.handler(new Request("http://x/"), {
      basePath: "/plugins/fake/",
      getSelection: () => ({}),
      onSelectionChange: () => () => {},
    });
    expect(await res.text()).toBe("from plugin");
  });

  test("rejects a declared process kind as unsupported", async () => {
    install({ tailorUi: { id: "fake", title: "Fake", kind: "process", command: "x" } });
    await expect(discoverTab(SPEC, project)).rejects.toThrow(/kind "process" is not supported/);
  });

  test("reports no-ui-support when the installed version declares other tabs only", async () => {
    install({ tailorUi: { id: "other", title: "Fake", kind: "module", entry: "./dist/ui.js" } });
    expect(await discoverTab(SPEC, project)).toEqual({
      id: "fake",
      title: "Fake",
      state: "no-ui-support",
    });
  });

  test("mounts the tab with its id from a plugin that declares several", async () => {
    install(
      {
        tailorUi: { id: "other", title: "Other", kind: "module", entry: "./dist/other.js" },
        tailorUiTabs: [{ id: "fake", title: "Fake", kind: "module", entry: "./dist/ui.js" }],
      },
      {
        "dist/other.js": 'export default () => new Response("other");\n',
        "dist/ui.js": 'export default () => new Response("fake");\n',
      },
    );
    const tab = await discoverTab(SPEC, project);
    if (tab.state !== "mounted") throw new Error(`unexpected state ${tab.state}`);
    const res = await tab.handler(new Request("http://x/"), {
      basePath: "/plugins/fake/",
      getSelection: () => ({}),
      onSelectionChange: () => () => {},
    });
    expect(await res.text()).toBe("fake");
  });

  test("rejects an entry that does not export a handler function", async () => {
    install(
      { tailorUi: { id: "fake", title: "Fake", kind: "module", entry: "./dist/ui.js" } },
      { "dist/ui.js": "export default 1;\n" },
    );
    await expect(discoverTab(SPEC, project)).rejects.toThrow(/default export/);
  });

  test("offers the Architecture overview first, then its Data flow, the ERD, then Seed", () => {
    expect(DEFAULT_TABS).toEqual([
      {
        id: "architecture",
        title: "Architecture",
        packageName: "@tailor-platform/sdk-plugin-architecture",
      },
      {
        id: "data-flow",
        title: "Data flow",
        packageName: "@tailor-platform/sdk-plugin-architecture",
      },
      { id: "tailordb-erd", title: "ERD", packageName: "@tailor-platform/sdk-plugin-tailordb-erd" },
      { id: "seed", title: "Seed", packageName: "@tailor-platform/sdk-plugin-seed" },
    ]);
  });
});
