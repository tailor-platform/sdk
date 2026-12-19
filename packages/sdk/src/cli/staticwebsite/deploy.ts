import * as fs from "fs";
import { Code, ConnectError } from "@connectrpc/connect";
import { lookup as mimeLookup } from "mime-types";
import pLimit from "p-limit";
import * as path from "pathe";
import { CLIError, internalError } from "#/cli/errors/errors";
import { type OperatorClient } from "#/cli/platform/client";
import { logger } from "#/cli/ui/logger";
import { createProgress, withTimeout } from "#/cli/ui/progress";
import { guardProgressListener } from "#/cli/ui/progress-listener";
import type { MessageInitShape } from "@bufbuild/protobuf";
import type { UploadFileRequestSchema } from "@tailor-platform/tailor-proto/staticwebsite_pb";

const CHUNK_SIZE = 64 * 1024; // 64KB
const IGNORED_FILES = new Set(
  [".DS_Store", "Thumbs.db", "desktop.ini"].map((name) => name.toLowerCase()),
);
function shouldIgnoreFile(fileName: string) {
  return IGNORED_FILES.has(fileName.toLowerCase());
}

// pathe would read a backslash or a drive letter in a name from readdir as path syntax.
function joinAsWritten(dir: string, name: string): string {
  return dir === "" ? name : `${dir}/${name}`;
}

export type DeployResult = {
  url: string;
  /** The number of files found under the directory, the skipped ones included */
  fileCount: number;
  skippedFiles: string[];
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
}

/**
 * Deploy a static website by creating a deployment, uploading files, and publishing it.
 * @param client - Operator client instance
 * @param workspaceId - Workspace ID
 * @param name - Static website name
 * @param distDir - Directory containing static site files
 * @param options - Receiver of the upload's progress
 * @returns Deployment result with URL, file count, and skipped files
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
 * @returns Deployment result with URL, file count, and skipped files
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
  const onProgress = guardProgressListener(
    options === true
      ? renderUploadProgress()
      : typeof options === "object" && options !== null
        ? options.onProgress
        : undefined,
  );
  const { deploymentId } = await client.createDeployment({
    workspaceId,
    name,
  });

  if (!deploymentId) {
    throw internalError("createDeployment returned empty deploymentId");
  }

  const { fileCount, skippedFiles } = await uploadDirectory(
    client,
    workspaceId,
    deploymentId,
    distDir,
    onProgress,
  );

  const { url } = await client.publishDeployment({
    workspaceId,
    deploymentId,
  });

  if (!url) {
    throw internalError("publishDeployment returned empty url");
  }

  return { url, fileCount, skippedFiles };
}

async function uploadDirectory(
  client: OperatorClient,
  workspaceId: string,
  deploymentId: string,
  rootDir: string,
  onProgress: DeployStaticWebsiteOptions["onProgress"],
): Promise<Pick<DeployResult, "fileCount" | "skippedFiles">> {
  const normalizedRoot = path.normalize(rootDir);
  const files = await collectFiles(normalizedRoot);
  if (files.length === 0) {
    logger.warn(`No files found under ${rootDir}`);
    return { fileCount: 0, skippedFiles: [] };
  }

  const concurrency = 5;
  const limit = pLimit(concurrency);

  const total = files.length;
  onProgress?.({ type: "uploadStarted", total });
  const skippedFiles: string[] = [];
  let failed = false;
  const reportProcessed = (relativePath: string, skipReason: string | undefined) => {
    if (failed) return;
    if (skipReason !== undefined) skippedFiles.push(`${relativePath} (${skipReason})`);
    onProgress?.({
      type: "fileProcessed",
      path: relativePath,
      skipped: skipReason !== undefined,
    });
  };

  await Promise.all(
    files.map((relativePath) =>
      limit(async () => {
        if (failed) return;
        try {
          reportProcessed(
            relativePath,
            await uploadSingleFile(client, workspaceId, deploymentId, normalizedRoot, relativePath),
          );
        } catch (error) {
          failed = true;
          throw error;
        }
      }),
    ),
  );

  onProgress?.({ type: "uploadFinished", total, skipped: skippedFiles.length });
  return { fileCount: total, skippedFiles };
}

/**
 * Recursively collect all deployable files under the given directory.
 * @param rootDir - Root directory to scan
 * @param currentDir - Current relative directory (for recursion)
 * @returns List of file paths relative to rootDir
 */
async function collectFiles(rootDir: string, currentDir = ""): Promise<string[]> {
  const dirPath = currentDir === "" ? rootDir : joinAsWritten(rootDir, currentDir);

  const entries = await fs.promises.readdir(dirPath, {
    withFileTypes: true,
  });
  const files: string[] = [];

  for (const entry of entries) {
    const rel = joinAsWritten(currentDir, entry.name);
    if (entry.isDirectory()) {
      const sub = await collectFiles(rootDir, rel);
      files.push(...sub);
    } else if (entry.isFile() && !entry.isSymbolicLink() && !shouldIgnoreFile(entry.name)) {
      files.push(rel);
    }
  }

  return files;
}

async function uploadSingleFile(
  client: OperatorClient,
  workspaceId: string,
  deploymentId: string,
  rootDir: string,
  filePath: string,
): Promise<string | undefined> {
  const absPath = joinAsWritten(rootDir, filePath);

  // mime-types reads a path without a separator as an extension.
  const mime = mimeLookup(`./${filePath}`);

  if (!mime) {
    return "unsupported content type; no MIME mapping found";
  }

  const contentType = mime;

  const readStream = fs.createReadStream(absPath, {
    highWaterMark: CHUNK_SIZE,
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
      await client.uploadFile(requestStream());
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
