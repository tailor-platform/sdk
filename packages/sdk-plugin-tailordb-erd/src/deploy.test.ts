import { runCommand } from "@tailor-platform/sdk/cli";
import { afterEach, describe, expect, test, vi } from "vitest";
import { erdDeployCommand } from "./deploy";

const sdk = vi.hoisted(() => ({
  assertWritable: vi.fn(),
  deployStaticWebsite: vi.fn(),
  withCommandDeployLock: vi.fn(
    async (_args: unknown, _target: unknown, run: () => Promise<unknown>) => await run(),
  ),
}));

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof import("@tailor-platform/sdk/cli")>(
    "@tailor-platform/sdk/cli",
  );
  return mockCliLogger(actual.logger);
});

vi.mock("@tailor-platform/sdk/cli", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tailor-platform/sdk/cli")>()),
  ...sdk,
  logger,
}));
vi.mock("./utils", () => ({
  initErdDeployContext: vi.fn().mockResolvedValue({ client: {}, workspaceId: "ws-1" }),
}));
vi.mock("./export", () => ({
  prepareErdBuilds: vi
    .fn()
    .mockResolvedValue([{ namespace: "main", erdSite: "main-erd", distDir: "/dist/main" }]),
}));

afterEach(() => {
  vi.restoreAllMocks();
});

describe("erdDeployCommand", () => {
  test("draws the upload progress the static website deploy reports", async () => {
    sdk.deployStaticWebsite.mockImplementation(
      async (
        _client: unknown,
        _workspaceId: string,
        _name: string,
        _distDir: string,
        options: { onProgress: (event: unknown) => void },
      ) => {
        options.onProgress({ type: "uploadStarted", total: 2 });
        options.onProgress({ type: "fileProcessed", path: "index.html", skipped: false });
        options.onProgress({ type: "fileProcessed", path: "notes.unknownext", skipped: true });
        options.onProgress({ type: "uploadFinished", total: 2, skipped: 1 });
        return { url: "https://main-erd.example", fileCount: 2, skippedFiles: [] };
      },
    );
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });

    const result = await runCommand(erdDeployCommand, []);

    expect(result.exitCode).toBe(0);
    expect(writes.join("")).toBe("\rUploading files 1/2 (50%)\rUploading files 2/2 (100%)\n");
  });

  test("draws no upload progress in JSON mode", async () => {
    sdk.deployStaticWebsite.mockResolvedValue({
      url: "https://main-erd.example",
      fileCount: 2,
      skippedFiles: [],
    });

    const jsonMode = logger.jsonMode;
    logger.jsonMode = true;
    try {
      expect((await runCommand(erdDeployCommand, [])).exitCode).toBe(0);
    } finally {
      logger.jsonMode = jsonMode;
    }

    expect(sdk.deployStaticWebsite).toHaveBeenCalledWith({}, "ws-1", "main-erd", "/dist/main", {
      onProgress: undefined,
    });
  });

  test("uploads nothing until it holds the deploy lock", async () => {
    sdk.withCommandDeployLock.mockRejectedValueOnce(new Error("held by another run"));

    const refused = await runCommand(erdDeployCommand, ["--lock-wait-timeout", "5m"]);

    expect(refused.error).toMatchObject({ message: "held by another run" });
    expect(sdk.withCommandDeployLock).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ "lock-wait-timeout": "5m" }),
      { workspaceId: "ws-1", operation: "tailordb erd deploy" },
      expect.any(Function),
    );
    expect(sdk.deployStaticWebsite).not.toHaveBeenCalled();
  });
});
