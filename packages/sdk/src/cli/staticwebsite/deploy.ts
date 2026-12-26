import * as fs from "fs";
import { Code, ConnectError } from "@connectrpc/connect";
import { lookup as mimeLookup } from "mime-types";
import pLimit from "p-limit";
import * as path from "pathe";
import { CLIError, internalError } from "#/cli/errors/errors";
import { type CLIWarning, reportWarning, withCollectedWarnings } from "#/cli/errors/warnings";
import { withCallSignal } from "#/cli/platform/call-signal";
import { type OperatorClient } from "#/cli/platform/client";
import { sendUntilAborted } from "#/cli/platform/wait-error";
import { createProgress, withTimeout } from "#/cli/ui/progress";
import { guardProgressListener } from "#/cli/ui/progress-listener";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { UploadFileRequestSchema } from "@tailor-platform/tailor-proto/staticwebsite_pb";

const CHUNK_SIZE = 64 * 1024; // 64KB
const IGNORED_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);
function shouldIgnoreFile(filePath: string) {
  const fileName = path.basename(filePath).toLowerCase();
  return IGNORED_FILES.has(fileName);
}

export type DeployResult = {
  url: string;
  /** The number of files found under the directory, the skipped ones included */
  fileCount: number;
  skippedFiles: string[];
  /** What the deploy warned about, such as a directory without files; left out when there is nothing */
  warnings?: CLIWarning[];
};

/**
 * What {@link deployStaticWebsite} reports while it uploads, discriminated by `type`:
 * - `uploadStarted`: the `total` files found under the directory start uploading; a directory without files reports nothing.
 * - `fileProcessed`: the file at `path`, relative to the directory, was uploaded, or `skipped` because its content type is unsupported or the Platform rejected it.
 * - `uploadFinished`: every file was processed, `skipped` of them skipped.
 */
export type StaticWebsiteDeployProgressEvent =
  | { type: "uploadStarted"; total: number }
  | { type: "fileProcessed"; path: string; skipped: boolean }
  | { type: "uploadFinished"; total: number; skipped: number };

/**
 * Build an `onProgress` handler for {@link deployStaticWebsite} that draws the upload progress line
 * on stderr, as the CLI prints it.
 * @returns The handler
 */
export function renderUploadProgress(): (event: StaticWebsiteDeployProgressEvent) => void {
  let progress: ReturnType<typeof createProgress> | undefined;
  return (event) => {
    switch (event.type) {
      case "uploadStarted":
        progress = createProgress("Uploading files", event.total);
        return;
      case "fileProcessed":
        progress?.update();
        return;
      case "uploadFinished":
        progress?.finish();
        return;
    }
  };
}

/** Options for {@link deployStaticWebsite}. */
export interface DeployStaticWebsiteOptions {
  /**
   * Receives the upload's progress. A promise it returns is not awaited. An error it throws, or a
   * rejection of that promise, is logged as a warning, once per call, and does not change what the
   * call does or returns.
   */
  onProgress?: ((event: StaticWebsiteDeployProgressEvent) => void) | undefined;
  /**
   * Stops the deploy at once, uploads in flight included, rejecting with the signal's reason; the
   * uploaded files are not published. Once publishing has started, it finishes, and the call
   * returns its result.
   */
  signal?: AbortSignal | undefined;
}

/**
 * Deploy a static website by creating a deployment, uploading files, and publishing it.
 * It does not take the workspace's deploy lock: in a CLI plugin's command, call it within
 * `withCommandDeployLock()`.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param name - Static website name
 * @param distDir - Directory containing static site files
 * @param options - Receiver of the upload's progress, and the signal that stops the deploy
 * @returns Deployment result with URL, file count, skipped files, and the warnings it reported
 */
export function deployStaticWebsite(
  client: OperatorClient,
  workspaceId: string,
  name: string,
  distDir: string,
  options?: DeployStaticWebsiteOptions,
): Promise<DeployResult>;
/**
 * Deploy a static website by creating a deployment, uploading files, and publishing it.
 * @deprecated since 2.57.0 — pass `onProgress` and print the events instead; until v3 removes it, `true` still prints the upload progress to stderr. codemod: v3/cli-static-website-show-progress
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param name - Static website name
 * @param distDir - Directory containing static site files
 * @param showProgress - Whether to print the upload progress
 * @returns Deployment result with URL, file count, skipped files, and the warnings it reported
 */
export function deployStaticWebsite(
  client: OperatorClient,
  workspaceId: string,
  name: string,
  distDir: string,
  showProgress?: boolean,
): Promise<DeployResult>;
export async function deployStaticWebsite(
  client: OperatorClient,
  workspaceId: string,
  name: string,
  distDir: string,
  options?: DeployStaticWebsiteOptions | boolean | null,
): Promise<DeployResult> {
  return await withCollectedWarnings(() =>
    deployWebsite(client, workspaceId, name, distDir, options),
  );
}

async function deployWebsite(
  client: OperatorClient,
  workspaceId: string,
  name: string,
  distDir: string,
  options: DeployStaticWebsiteOptions | boolean | null | undefined,
): Promise<DeployResult> {
  const listener =
    options === true
      ? renderUploadProgress()
      : typeof options === "object" && options !== null
        ? options.onProgress
        : undefined;
  const signal = typeof options === "object" && options !== null ? options.signal : undefined;
  signal?.throwIfAborted();
  await assertDirectory(distDir);
  const { deploymentId } = await sendUntilAborted(
    () => client.createDeployment({ workspaceId, name }, { signal }),
    signal,
  );

  if (!deploymentId) {
    throw internalError("createDeployment returned empty deploymentId");
  }

  const { fileCount, skippedFiles } = await uploadDirectory({
    client,
    workspaceId,
    deploymentId,
    name,
    rootDir: distDir,
    onProgress: listener,
    signal,
  });
  const { url } = await withCallSignal(signal, (call) =>
    call.bind(client).publishDeployment({ workspaceId, deploymentId }),
  );

  if (!url) {
    throw internalError("publishDeployment returned empty url");
  }

  return { url, fileCount, skippedFiles };
}

interface UploadDirectoryParams {
  client: OperatorClient;
  workspaceId: string;
  deploymentId: string;
  name: string;
  rootDir: string;
  onProgress: DeployStaticWebsiteOptions["onProgress"];
  signal: AbortSignal | undefined;
}

async function uploadDirectory(
  params: UploadDirectoryParams,
): Promise<Pick<DeployResult, "fileCount" | "skippedFiles">> {
  const { client, workspaceId, deploymentId, name, rootDir, signal } = params;
  const onProgress = guardProgressListener(params.onProgress);
  const files = await collectFiles(rootDir);
  if (files.length === 0) {
    reportWarning({
      type: "staticWebsiteFilesNotFound",
      message: `No files found under ${rootDir}`,
      context: { name, directory: rootDir },
    });
    return { fileCount: 0, skippedFiles: [] };
  }

  const concurrency = 5;
  const limit = pLimit(concurrency);

  const total = files.length;
  onProgress({ type: "uploadStarted", total });
  const skippedFiles: string[] = [];

  await Promise.all(
    files.map((relativePath) =>
      limit(async () => {
        signal?.throwIfAborted();
        const skipReason = await uploadSingleFile({
          client,
          workspaceId,
          deploymentId,
          rootDir,
          filePath: relativePath,
          signal,
        });
        if (skipReason !== undefined) skippedFiles.push(`${relativePath} (${skipReason})`);
        onProgress({
          type: "fileProcessed",
          path: relativePath,
          skipped: skipReason !== undefined,
        });
      }),
    ),
  );

  onProgress({ type: "uploadFinished", total, skipped: skippedFiles.length });
  return { fileCount: total, skippedFiles };
}

async function assertDirectory(dir: string): Promise<void> {
  const info = await fs.promises.stat(dir).catch((error: unknown) => {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  });
  if (!info?.isDirectory()) {
    throw CLIError({
      code: "DIRECTORY_NOT_FOUND",
      message: `Directory not found or not a directory: ${dir}`,
    });
  }
}

/**
 * Recursively collect all deployable files under the given directory.
 * @param rootDir - Root directory to scan
 * @param currentDir - Current relative directory (for recursion)
 * @returns List of file paths relative to rootDir
 */
async function collectFiles(rootDir: string, currentDir = ""): Promise<string[]> {
  const dirPath = path.join(rootDir, currentDir);

  const entries = await fs.promises.readdir(dirPath, {
    withFileTypes: true,
  });
  const files: string[] = [];

  for (const entry of entries) {
    const rel = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      const sub = await collectFiles(rootDir, rel);
      files.push(...sub);
    } else if (entry.isFile() && !entry.isSymbolicLink() && !shouldIgnoreFile(rel)) {
      files.push(rel);
    }
  }

  return files;
}

interface UploadSingleFileParams {
  client: OperatorClient;
  workspaceId: string;
  deploymentId: string;
  rootDir: string;
  filePath: string;
  signal: AbortSignal | undefined;
}

async function uploadSingleFile(params: UploadSingleFileParams): Promise<string | undefined> {
  const { client, workspaceId, deploymentId, rootDir, filePath, signal } = params;
  const absPath = path.join(rootDir, filePath);

  const mime = mimeLookup(filePath);

  if (!mime) {
    return "unsupported content type; no MIME mapping found";
  }

  const contentType = mime;

  const readStream = fs.createReadStream(absPath, {
    highWaterMark: CHUNK_SIZE,
    signal,
  });

  async function* requestStream(): AsyncIterable<MessageInitShape<typeof UploadFileRequestSchema>> {
    yield {
      payload: {
        case: "initialMetadata",
        value: {
          workspaceId,
          deploymentId,
          filePath,
          contentType,
        },
      },
    };
    for await (const chunk of readStream) {
      yield {
        payload: {
          case: "chunkData",
          value: chunk as Buffer,
        },
      };
    }
  }

  async function uploadWithLogging(): Promise<string | undefined> {
    try {
      await sendUntilAborted(() => client.uploadFile(requestStream(), { signal }), signal);
      return undefined;
    } catch (error) {
      if (error instanceof ConnectError && error.code === Code.InvalidArgument) {
        return `server rejected file as invalid: ${error.message}`;
      }
      // For non-validation errors, fail the deployment as before.
      throw error;
    }
  }

  return await withTimeout(
    uploadWithLogging(),
    // 2 minutes per file
    2 * 60_000,
    () =>
      CLIError({
        code: "STATIC_WEBSITE_UPLOAD_TIMEOUT",
        message: `Upload timed out for "${filePath}"`,
        context: { file: filePath },
      }),
  );
}

/**
 * Create the error for a static website deployment that outlasts its 10-minute limit.
 * @returns CLIError coded `STATIC_WEBSITE_DEPLOY_TIMEOUT`
 */
export function staticWebsiteDeployTimeoutError(): CLIError {
  return CLIError({
    code: "STATIC_WEBSITE_DEPLOY_TIMEOUT",
    message: "Deployment timed out after 10 minutes.",
  });
}
