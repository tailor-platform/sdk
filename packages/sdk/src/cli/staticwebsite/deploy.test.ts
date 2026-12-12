import * as fs from "node:fs";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { captureStderr, captureStdoutStream } from "#/cli/test-helpers/capture-output";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import {
  deployStaticWebsite,
  renderUploadProgress,
  type StaticWebsiteDeployProgressEvent,
} from "./deploy";

function siteClient() {
  return mockOperatorClient({
    createDeployment: { deploymentId: "deployment-1" },
    uploadFile: async (requests) => {
      for await (const _request of requests) {
        // Drain the stream as the Platform does.
      }
      return {};
    },
    publishDeployment: { url: "https://site.example" },
  });
}

function writeSite(dir: string): void {
  fs.writeFileSync(path.join(dir, "index.html"), "<html></html>");
  fs.writeFileSync(path.join(dir, "app.css"), "body {}");
  fs.writeFileSync(path.join(dir, "notes.unknownext"), "?");
}

describe("deployStaticWebsite", () => {
  test("prints nothing without a fifth argument, and returns the URL, the file count, and the skipped files", async () => {
    using tmp = tempDir("static-website-deploy-");
    writeSite(tmp.dir);
    using stdout = captureStdoutStream();
    using stderr = captureStderr();

    const result = await deployStaticWebsite(siteClient(), "ws-1", "site", tmp.dir);

    expect(result).toEqual({
      url: "https://site.example",
      fileCount: 3,
      skippedFiles: ["notes.unknownext (unsupported content type; no MIME mapping found)"],
    });
    expect(stdout.output).toBe("");
    expect(stderr.output).toBe("");
  });

  test("reports the upload through onProgress", async () => {
    using tmp = tempDir("static-website-deploy-");
    writeSite(tmp.dir);
    const events: StaticWebsiteDeployProgressEvent[] = [];
    using stderr = captureStderr();

    await deployStaticWebsite(siteClient(), "ws-1", "site", tmp.dir, {
      onProgress: (event) => events.push(event),
    });

    expect(stderr.output).toBe("");
    expect(events[0]).toEqual({ type: "uploadStarted", total: 3 });
    expect(events.slice(1, 4)).toEqual(
      expect.arrayContaining([
        { type: "fileProcessed", path: "index.html", skipped: false },
        { type: "fileProcessed", path: "app.css", skipped: false },
        { type: "fileProcessed", path: "notes.unknownext", skipped: true },
      ]),
    );
    expect(events.slice(4)).toEqual([{ type: "uploadFinished", total: 3, skipped: 1 }]);
  });

  test("still prints the upload progress when told to with true", async () => {
    using tmp = tempDir("static-website-deploy-");
    writeSite(tmp.dir);
    using stderr = captureStderr();

    // oxlint-disable-next-line typescript/no-deprecated -- pins the deprecated overload until v3 removes it
    await deployStaticWebsite(siteClient(), "ws-1", "site", tmp.dir, true);

    expect(stderr.output).toBe(
      "\rUploading files 1/3 (33%)\rUploading files 2/3 (67%)\rUploading files 3/3 (100%)\n",
    );
  });

  test("warns about a directory without files, reporting no upload", async () => {
    using tmp = tempDir("static-website-deploy-");
    const events: StaticWebsiteDeployProgressEvent[] = [];
    using stderr = captureStderr();

    const result = await deployStaticWebsite(siteClient(), "ws-1", "site", tmp.dir, {
      onProgress: (event) => events.push(event),
    });

    expect(result).toMatchObject({ fileCount: 0, skippedFiles: [] });
    expect(events).toEqual([]);
    expect(stderr.output).toContain(`No files found under ${tmp.dir}`);
  });
});

describe("renderUploadProgress", () => {
  test("draws the upload line the CLI prints", () => {
    using stderr = captureStderr();
    const render = renderUploadProgress();

    render({ type: "uploadStarted", total: 2 });
    render({ type: "fileProcessed", path: "index.html", skipped: false });
    render({ type: "fileProcessed", path: "notes.unknownext", skipped: true });
    render({ type: "uploadFinished", total: 2, skipped: 1 });

    expect(stderr.output).toBe("\rUploading files 1/2 (50%)\rUploading files 2/2 (100%)\n");
  });
});
