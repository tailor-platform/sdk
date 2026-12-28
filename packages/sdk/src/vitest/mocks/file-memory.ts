import { concat, timeAfter } from "./shared";
import type { DownloadMetadata, TailorDBFileAPI, TailorDBFileErrorCode } from "../../runtime/file";

/**
 * A file that `mockFile({ onUnhandled: "memory" })` keeps. Left out, `contentType` is
 * `application/octet-stream`, and `lastUploadedAt` is when the mock was acquired.
 *
 * **Beta:** This API may change in future releases.
 */
export interface MockStoredFile {
  data: Uint8Array;
  contentType?: string | undefined;
  lastUploadedAt?: string | undefined;
}

type FileAddress = Parameters<TailorDBFileAPI["download"]>;

const DEFAULT_CONTENT_TYPE = "application/octet-stream";
const TYPES_STORED_AS_DEFAULT = new Set([
  "application/x-www-form-urlencoded",
  "application/x-binary",
  "application/binary",
  "application/octet",
  "binary",
  "file",
  "data",
]);
const UPLOAD_LIMIT = 100 * 1024 * 1024;
const BULK_DOWNLOAD_LIMIT = 10 * 1024 * 1024;
const CHUNK_SIZE = 32 * 1024;

function fileError(message: string, code: TailorDBFileErrorCode): Error {
  const { TailorDBFileError: FileError = Error } = globalThis as {
    TailorDBFileError?: ErrorConstructor;
  };
  return Object.assign(new FileError(message), { name: "TailorDBFileError", code });
}

function storedContentType(contentType: string): string {
  const [type = ""] = contentType.split(";");
  const isGeneric = TYPES_STORED_AS_DEFAULT.has(type.trim().toLowerCase());
  return isGeneric ? DEFAULT_CONTENT_TYPE : contentType;
}

function* chunksOf(data: Uint8Array): Generator<Uint8Array> {
  for (let at = 0; at < data.length; at += CHUNK_SIZE) yield data.subarray(at, at + CHUNK_SIZE);
}

async function sha256(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(data));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Create a `tailordb.file` that keeps files in memory.
 * @returns The API, access to the kept files, and a way to remove them all
 */
export function createFileMemory() {
  const acquiredAt = new Date().toISOString();
  const fields = new Map<string, Map<string, MockStoredFile>>();

  function stored(namespace: string, tableName: string, fieldName: string) {
    const path = [namespace, tableName, fieldName].join("/");
    const files = fields.get(path) ?? new Map<string, MockStoredFile>();
    fields.set(path, files);
    return files;
  }

  const find = (at: FileAddress) => stored(at[0], at[1], at[2]).get(at[3]);

  async function store(
    address: FileAddress,
    data: Uint8Array,
    contentType: string | undefined,
    tooLarge: TailorDBFileErrorCode,
  ) {
    if (data.length > UPLOAD_LIMIT) {
      throw fileError("File size exceeds maximum allowed for upload", tooLarge);
    }
    const [namespace, tableName, fieldName, recordId] = address;
    const replaced = find(address);
    stored(namespace, tableName, fieldName).set(recordId, {
      data,
      contentType: storedContentType(contentType ?? DEFAULT_CONTENT_TYPE),
      lastUploadedAt: timeAfter(replaced && (replaced.lastUploadedAt ?? acquiredAt)),
    });
    return { metadata: { fileSize: data.length, sha256sum: await sha256(data) } };
  }

  async function metadataOf(file: MockStoredFile): Promise<DownloadMetadata> {
    return {
      contentType: file.contentType ?? DEFAULT_CONTENT_TYPE,
      fileSize: file.data.length,
      sha256sum: await sha256(file.data),
      lastUploadedAt: file.lastUploadedAt ?? acquiredAt,
    };
  }

  const api: TailorDBFileAPI = {
    async upload(namespace, tableName, fieldName, recordId, data, options) {
      const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
      const copy = new Uint8Array(bytes).slice();
      const address: FileAddress = [namespace, tableName, fieldName, recordId];
      return store(address, copy, options?.contentType, "OPERATION_FAILED");
    },
    async uploadStream(namespace, tableName, fieldName, recordId, readableStream, options) {
      const chunks: Uint8Array[] = [];
      const address: FileAddress = [namespace, tableName, fieldName, recordId];
      const storeChunks = () =>
        store(address, concat(chunks), options?.contentType, "STREAM_ERROR");
      try {
        for await (const chunk of readableStream) chunks.push(new Uint8Array(chunk).slice());
      } catch {
        // The platform keeps what it received before the source failed.
        if (chunks.length > 0) await storeChunks();
        throw fileError("Unexpected error during file upload stream", "STREAM_ERROR");
      }
      return storeChunks();
    },
    async download(...address) {
      const file = find(address);
      if (!file) throw new Error("Failed to receive download chunk: file not found");
      if (file.data.length > BULK_DOWNLOAD_LIMIT) {
        throw fileError("File size exceeds maximum allowed for bulk download", "FILE_TOO_LARGE");
      }
      return { data: new Uint8Array(file.data), metadata: await metadataOf(file) };
    },
    async downloadAsBase64(...address) {
      const { data, metadata } = await api.download(...address);
      let binary = "";
      for (const chunk of chunksOf(data)) binary += String.fromCharCode(...chunk);
      return { data: btoa(binary), metadata };
    },
    async downloadStream(...address) {
      const file = find(address);
      if (!file) throw fileError("Failed to retrieve file metadata from stream", "STREAM_ERROR");
      const chunks = chunksOf(new Uint8Array(file.data));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      });
      return { body, metadata: await metadataOf(file) };
    },
    async delete(namespace, tableName, fieldName, recordId) {
      stored(namespace, tableName, fieldName).delete(recordId);
    },
    async getMetadata(...address) {
      const file = find(address);
      const metadata = file
        ? await metadataOf(file)
        : { contentType: "", fileSize: 0, sha256sum: "", lastUploadedAt: "" };
      return { ...metadata, urlPath: `/files/tailordb/${address.join("/")}` };
    },
  };

  return { api, stored, clear: () => fields.forEach((files) => files.clear()) };
}
