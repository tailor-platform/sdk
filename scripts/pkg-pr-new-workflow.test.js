import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { pluginPackages } from "./plugin-packages.js";

const workflow = readFileSync(
  new URL("../.github/workflows/pkg-pr-new.yml", import.meta.url),
  "utf8",
);
const publishCommand = workflow.split("\n").find((line) => line.includes("pkg-pr-new publish"));
const buildCommand = readFileSync(
  new URL("../.github/actions/install-deps/action.yml", import.meta.url),
  "utf8",
)
  .split("\n")
  .find((line) => /^\s+run: pnpm --filter .* run build$/.test(line));

describe("pkg.pr.new workflow", () => {
  test("uses repository-qualified preview URLs for the combined publish", () => {
    for (const packageName of ["sdk", "create-sdk", "sdk-plugin-seed", "sdk-plugin-frontend"]) {
      expect(workflow).toContain(
        `https://pkg.pr.new/tailor-platform/sdk/@tailor-platform/${packageName}@\${SHA}`,
      );
    }

    expect(workflow).not.toContain("SHORT_SHA");

    expect(publishCommand).toBeDefined();
    expect(publishCommand).toContain("--no-compact");
  });

  test.each(pluginPackages())("builds and publishes $dir", ({ dir, name }) => {
    expect([...(buildCommand ?? "").matchAll(/--filter (\S+)/g)].map(([, arg]) => arg)).toContain(
      name,
    );
    expect(
      [...(publishCommand ?? "").matchAll(/"(packages\/[^"]+)"/g)].map(([, arg]) => arg),
    ).toContain(`packages/${dir}`);
  });

  test("exposes the frontend plugin's preview URL", () => {
    expect(workflow).toContain(
      "frontend_plugin_url: ${{ steps.urls.outputs.frontend_plugin_url }}",
    );
  });

  test("smoke-tests the generators template seed dependency", () => {
    expect(workflow).toContain("template: generators");
    expect(workflow).toContain("EXPECTED_SEED_PLUGIN_URL");
    expect(workflow).toContain('.devDependencies["@tailor-platform/sdk-plugin-seed"]');
  });

  test("scopes the pnpm smoke-test install to the SDK's own postinstall", () => {
    expect(workflow).toContain("pnpm install --ignore-scripts");
    expect(workflow).toContain("node node_modules/@tailor-platform/sdk/postinstall.mjs");
  });
});
