import * as fs from "node:fs";
import { runCommand } from "@politty/zod";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { captureStderr, captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { deployLockRpcs } from "#/cli/test-helpers/deploy-lock";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { deployCommand } from "./deploy";

function siteDeps(): FakeCliDeps {
  platformLoginForTest({ workspaceId: testWorkspaceId });
  return fakeCliDeps({
    client: mockOperatorClient({
      ...deployLockRpcs(),
      createDeployment: { deploymentId: "deployment-1" },
      uploadFile: async (requests) => {
        for await (const _request of requests) {
          // Drain the stream as the Platform does.
        }
        return {};
      },
      publishDeployment: { url: "https://site.example" },
    }),
  });
}

describe("staticwebsite deploy", () => {
  test("draws the upload progress for a person", async () => {
    using tmp = tempDir("staticwebsite-deploy-command-");
    fs.writeFileSync(path.join(tmp.dir, "index.html"), "<html></html>");
    const deps = siteDeps();
    using _stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode(false);

    const result = await runCommand(deployCommand, ["--name", "site", "--dir", tmp.dir], {
      deps,
    });

    expect(result.error).toBeUndefined();
    expect(stderr.output).toContain("\rUploading files 1/1 (100%)\n");
  });

  test("leaves the upload progress out of JSON output", async () => {
    using tmp = tempDir("staticwebsite-deploy-command-");
    fs.writeFileSync(path.join(tmp.dir, "index.html"), "<html></html>");
    const deps = siteDeps();
    using stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode();

    const result = await runCommand(deployCommand, ["--name", "site", "--dir", tmp.dir], {
      deps,
    });

    expect(result.error).toBeUndefined();
    expect(stderr.output).not.toContain("Uploading files");
    expect(JSON.parse(stdout.output)).toEqual({
      name: "site",
      workspaceId: testWorkspaceId,
      url: "https://site.example",
      skippedFiles: [],
    });
  });

  test("warns about no skipped file for a directory that holds a .DS_Store", async () => {
    using tmp = tempDir("staticwebsite-deploy-command-");
    fs.writeFileSync(path.join(tmp.dir, "index.html"), "<html></html>");
    fs.writeFileSync(path.join(tmp.dir, ".DS_Store"), "");
    const deps = siteDeps();
    using _stdout = captureStdout();
    using stderr = captureStderr();
    using _json = jsonMode(false);

    const result = await runCommand(deployCommand, ["--name", "site", "--dir", tmp.dir], {
      deps,
    });

    expect(result.error).toBeUndefined();
    expect(stderr.output).toContain("\rUploading files 1/1 (100%)\n");
    expect(stderr.output).not.toContain("some files failed to upload");
  });

  test("lists a directory without files under warnings in JSON output", async () => {
    using tmp = tempDir("staticwebsite-deploy-command-");
    const deps = siteDeps();
    using stdout = captureStdout();
    using _stderr = captureStderr();
    using _json = jsonMode();

    const result = await runCommand(deployCommand, ["--name", "site", "--dir", tmp.dir], {
      deps,
    });

    expect(result.error).toBeUndefined();
    expect(JSON.parse(stdout.output)).toMatchObject({
      warnings: [
        {
          type: "staticWebsiteFilesNotFound",
          context: {
            name: "site",
            directory: expect.stringContaining("staticwebsite-deploy-command-"),
          },
        },
      ],
    });
  });
});
