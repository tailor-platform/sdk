import * as fs from "node:fs";
import { Code, ConnectError } from "@connectrpc/connect";
import { tempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test } from "vitest";
import { captureStderr, captureStdoutStream } from "#/cli/test-helpers/capture-output";
import { mockOperatorClient, withSendGate } from "#/cli/test-helpers/operator-client";
import { assertDefined } from "#/utils/assert";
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

type UploadedFile = { path: string };

function recordingClient(uploaded: UploadedFile[]) {
  return mockOperatorClient({
    createDeployment: { deploymentId: "deployment-1" },
    uploadFile: async (requests) => {
      const file: UploadedFile = { path: "" };
      for await (const { payload } of requests) {
        if (payload?.case === "initialMetadata") file.path = payload.value.filePath ?? "";
      }
      uploaded.push(file);
      return {};
    },
    publishDeployment: { url: "https://site.example" },
  });
}

function rejectOnAbort(signal: AbortSignal | undefined): Promise<never> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener(
      "abort",
      () => reject(ConnectError.from(signal.reason, Code.Canceled)),
      { once: true },
    );
  });
}

async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`still pending after ${ms} ms`)), ms);
  });
  try {
    return await Promise.race([promise, pending]);
  } finally {
    clearTimeout(timer);
  }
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

  test("returns the warning about a directory without files", async () => {
    using tmp = tempDir("static-website-deploy-");
    using _stderr = captureStderr();

    const { warnings } = await deployStaticWebsite(siteClient(), "ws-1", "site", tmp.dir);

    expect(warnings).toEqual([
      {
        type: "staticWebsiteFilesNotFound",
        message: `No files found under ${tmp.dir}`,
        context: { name: "site", directory: tmp.dir },
      },
    ]);
  });

  test.each([
    { when: "while the first files upload", files: 8, abortFirst: false, maxUploads: 5 },
    { when: "while the last file uploads", files: 1, abortFirst: false, maxUploads: 1 },
    { when: "before the deploy starts", files: 1, abortFirst: true, maxUploads: 0 },
  ])(
    "stops before the next upload and publishes nothing when the signal aborts $when",
    async ({ files, abortFirst, maxUploads }) => {
      using tmp = tempDir("static-website-deploy-");
      for (let file = 0; file < files; file++) {
        fs.writeFileSync(path.join(tmp.dir, `page-${file}.html`), "<html></html>");
      }
      const controller = new AbortController();
      const reason = new Error("stop");
      if (abortFirst) controller.abort(reason);
      const client = siteClient();
      const upload = assertDefined(client.uploadFile.getMockImplementation(), "upload mock");
      client.uploadFile.mockImplementation(async (...args) => {
        controller.abort(reason);
        return await upload(...args);
      });

      await expect(
        deployStaticWebsite(client, "ws-1", "site", tmp.dir, { signal: controller.signal }),
      ).rejects.toBe(reason);
      expect(client.createDeployment).toHaveBeenCalledTimes(abortFirst ? 0 : 1);
      expect(client.uploadFile.mock.calls.length).toBeLessThanOrEqual(maxUploads);
      expect(client.publishDeployment).not.toHaveBeenCalled();
    },
  );

  test.each([
    {
      request: "createDeployment",
      hang: (client: ReturnType<typeof siteClient>, abort: () => void) =>
        client.createDeployment.mockImplementation((_request, options) => {
          const pending = rejectOnAbort(options?.signal);
          abort();
          return pending;
        }),
    },
    {
      request: "uploadFile",
      hang: (client: ReturnType<typeof siteClient>, abort: () => void) =>
        client.uploadFile.mockImplementation((_requests, options) => {
          const pending = rejectOnAbort(options?.signal);
          abort();
          return pending;
        }),
    },
  ])(
    "rejects with the signal's reason without waiting for $request in flight",
    async ({ hang }) => {
      using tmp = tempDir("static-website-deploy-");
      fs.writeFileSync(path.join(tmp.dir, "index.html"), "<html></html>");
      const controller = new AbortController();
      const reason = new Error("stop");
      const client = siteClient();
      hang(client, () => controller.abort(reason));

      await expect(
        settleWithin(
          deployStaticWebsite(client, "ws-1", "site", tmp.dir, { signal: controller.signal }),
          1000,
        ),
      ).rejects.toBe(reason);
      expect(client.publishDeployment).not.toHaveBeenCalled();
    },
  );

  test("publishes nothing when the signal aborts while the publish waits to be sent", async () => {
    using tmp = tempDir("static-website-deploy-");
    fs.writeFileSync(path.join(tmp.dir, "index.html"), "<html></html>");
    const controller = new AbortController();
    const reason = new Error("stop");
    const client = siteClient();
    const gated = withSendGate(client, (method) => {
      if (method === "publishDeployment") controller.abort(reason);
    });

    await expect(
      deployStaticWebsite(gated, "ws-1", "site", tmp.dir, { signal: controller.signal }),
    ).rejects.toBe(reason);
    expect(client.publishDeployment).not.toHaveBeenCalled();
  });

  test.each([
    { when: "is missing", target: (dir: string) => path.join(dir, "missing") },
    {
      when: "is a file",
      target: (dir: string) => {
        const file = path.join(dir, "index.html");
        fs.writeFileSync(file, "<html></html>");
        return file;
      },
    },
  ])(
    "rejects with DIRECTORY_NOT_FOUND before creating a deployment when the directory $when",
    async ({ target }) => {
      using tmp = tempDir("static-website-deploy-");
      const client = siteClient();

      await expect(
        deployStaticWebsite(client, "ws-1", "site", target(tmp.dir)),
      ).rejects.toMatchObject({ code: "DIRECTORY_NOT_FOUND" });
      expect(client.createDeployment).not.toHaveBeenCalled();
    },
  );
});
