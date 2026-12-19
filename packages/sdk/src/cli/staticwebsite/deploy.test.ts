import * as fs from "node:fs";
import { Code, ConnectError } from "@connectrpc/connect";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test, vi } from "vitest";
import { captureStderr, captureStdoutStream } from "#/cli/test-helpers/capture-output";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { deployStaticWebsite, type StaticWebsiteDeployProgressEvent } from "./deploy";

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

type UploadedFile = { path: string; contentType: string; content: string };

function recordingClient(uploaded: UploadedFile[]) {
  return mockOperatorClient({
    createDeployment: { deploymentId: "deployment-1" },
    uploadFile: async (requests) => {
      const file: UploadedFile = { path: "", contentType: "", content: "" };
      for await (const { payload } of requests) {
        if (payload?.case === "initialMetadata") {
          file.path = payload.value.filePath ?? "";
          file.contentType = payload.value.contentType ?? "";
        } else if (payload?.case === "chunkData") {
          file.content += Buffer.from(payload.value).toString();
        }
      }
      uploaded.push(file);
      return {};
    },
    publishDeployment: { url: "https://site.example" },
  });
}

function byPath(a: UploadedFile, b: UploadedFile): number {
  return a.path < b.path ? -1 : 1;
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

  test("publishes the site when onProgress throws, and warns about it", async () => {
    using tmp = tempDir("static-website-deploy-");
    writeSite(tmp.dir);
    using stderr = captureStderr();

    const result = await deployStaticWebsite(siteClient(), "ws-1", "site", tmp.dir, {
      onProgress: () => {
        throw new Error("listener failed");
      },
    });

    expect(result.url).toBe("https://site.example");
    expect(stderr.output).toContain("A progress listener failed: listener failed");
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

  test("prints nothing when the fifth argument is null", async () => {
    using tmp = tempDir("static-website-deploy-");
    writeSite(tmp.dir);
    using stderr = captureStderr();

    // oxlint-disable-next-line typescript/no-deprecated -- pins the deprecated overload until v3 removes it
    await deployStaticWebsite(siteClient(), "ws-1", "site", tmp.dir, null as unknown as boolean);

    expect(stderr.output).toBe("");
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

  test("leaves OS metadata files out, in any letter case and at any depth", async () => {
    using tmp = tempDir("static-website-deploy-");
    fs.mkdirSync(path.join(tmp.dir, "assets"));
    fs.writeFileSync(path.join(tmp.dir, "index.html"), "<html></html>");
    fs.writeFileSync(path.join(tmp.dir, "assets", "app.css"), "body {}");
    for (const name of [".DS_Store", "assets/.DS_Store", "Thumbs.db", "assets/DESKTOP.INI"]) {
      fs.writeFileSync(path.join(tmp.dir, name), "");
    }
    const uploaded: UploadedFile[] = [];

    const result = await deployStaticWebsite(recordingClient(uploaded), "ws-1", "site", tmp.dir);

    expect(result).toEqual({ url: "https://site.example", fileCount: 2, skippedFiles: [] });
    expect(uploaded.map((file) => file.path).toSorted()).toEqual(["assets/app.css", "index.html"]);
  });

  test("skips a file without an extension at the root as in a subdirectory", async () => {
    using tmp = tempDir("static-website-deploy-");
    fs.mkdirSync(path.join(tmp.dir, "sub"));
    fs.writeFileSync(path.join(tmp.dir, "index.html"), "<html></html>");
    fs.writeFileSync(path.join(tmp.dir, "log"), "entry");
    fs.writeFileSync(path.join(tmp.dir, "sub", "log"), "entry");
    const uploaded: UploadedFile[] = [];

    const result = await deployStaticWebsite(recordingClient(uploaded), "ws-1", "site", tmp.dir);

    expect(result.skippedFiles.toSorted()).toEqual([
      "log (unsupported content type; no MIME mapping found)",
      "sub/log (unsupported content type; no MIME mapping found)",
    ]);
    expect(uploaded.map((file) => file.path)).toEqual(["index.html"]);
  });

  test("starts no upload and reports no progress after an upload has failed", async () => {
    using tmp = tempDir("static-website-deploy-");
    for (let i = 0; i < 12; i++) {
      fs.writeFileSync(path.join(tmp.dir, `page${i}.html`), "<html></html>");
    }
    const started: string[] = [];
    const client = mockOperatorClient({
      createDeployment: { deploymentId: "deployment-1" },
      uploadFile: async (requests) => {
        for await (const { payload } of requests) {
          if (payload?.case !== "initialMetadata") continue;
          started.push(payload.value.filePath ?? "");
          if (started.length === 1) throw new ConnectError("platform is down", Code.Unavailable);
        }
        return {};
      },
      publishDeployment: { url: "https://site.example" },
    });
    const events: StaticWebsiteDeployProgressEvent[] = [];

    await expect(
      deployStaticWebsite(client, "ws-1", "site", tmp.dir, {
        onProgress: (event) => events.push(event),
      }),
    ).rejects.toThrow("platform is down");
    await vi.waitFor(() => expect(started).toHaveLength(5));
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(started).toHaveLength(5);
    expect(events).toEqual([{ type: "uploadStarted", total: 12 }]);
    expect(client.publishDeployment).not.toHaveBeenCalled();
  });

  describe.skipIf(process.platform === "win32")("names only a POSIX file system allows", () => {
    test("uploads a file named with a backslash as itself, beside the nested file it spells", async () => {
      using tmp = tempDir("static-website-deploy-");
      fs.mkdirSync(path.join(tmp.dir, "a"));
      fs.writeFileSync(path.join(tmp.dir, "a", "b.html"), "nested");
      fs.writeFileSync(`${tmp.dir}/a\\b.html`, "backslash");
      const uploaded: UploadedFile[] = [];

      const result = await deployStaticWebsite(recordingClient(uploaded), "ws-1", "site", tmp.dir);

      expect(result).toMatchObject({ fileCount: 2, skippedFiles: [] });
      expect(uploaded.toSorted(byPath)).toEqual([
        { path: "a/b.html", contentType: "text/html", content: "nested" },
        { path: "a\\b.html", contentType: "text/html", content: "backslash" },
      ]);
    });

    test("reads no file outside the directory for a name that starts with ..\\", async () => {
      using tmp = tempDir("static-website-deploy-");
      const site = path.join(tmp.dir, "site");
      fs.mkdirSync(site);
      fs.writeFileSync(path.join(tmp.dir, "outside.html"), "outside the site");
      fs.writeFileSync(`${site}/..\\outside.html`, "inside the site");
      const uploaded: UploadedFile[] = [];

      await deployStaticWebsite(recordingClient(uploaded), "ws-1", "site", site);

      expect(uploaded).toEqual([
        { path: "..\\outside.html", contentType: "text/html", content: "inside the site" },
      ]);
    });

    test("uploads the files of a directory named like a drive", async () => {
      using tmp = tempDir("static-website-deploy-");
      fs.mkdirSync(`${tmp.dir}/c:`);
      fs.writeFileSync(`${tmp.dir}/c:/x.html`, "drive");
      const uploaded: UploadedFile[] = [];

      await deployStaticWebsite(recordingClient(uploaded), "ws-1", "site", tmp.dir);

      expect(uploaded).toEqual([{ path: "c:/x.html", contentType: "text/html", content: "drive" }]);
    });
  });
});
