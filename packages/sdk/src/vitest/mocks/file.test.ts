/**
 * Tests for the files `mockFile({ onUnhandled: "memory" })` keeps.
 */
import { aroundEach, describe, expect, test } from "vitest";
import { injectMocks, mockFile } from "#/vitest/mock";

const fileApi = () => globalThis.tailordb.file;
const field = ["main", "Document", "attachment"] as const;
const at = [...field, "r-1"] as const;

// A source that sends the chunks, then closes, or fails when `error` is set.
function sourceOf(chunks: (Uint8Array | ArrayBuffer)[], error?: Error) {
  return new ReadableStream<Uint8Array | ArrayBuffer>({
    pull(controller) {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else if (error) controller.error(error);
      else controller.close();
    },
  });
}

async function readChunks(body: ReadableStream<Uint8Array>): Promise<Uint8Array[]> {
  const chunks: Uint8Array[] = [];
  for await (const chunk of body) chunks.push(chunk);
  return chunks;
}

describe('mockFile({ onUnhandled: "memory" })', () => {
  aroundEach(async (runTest) => {
    using _mocks = injectMocks(globalThis);
    await runTest();
  });

  test("answers every read with the uploaded file", async () => {
    using _file = mockFile({ onUnhandled: "memory" });
    const before = Date.now();
    const sha256sum = "039058c6f2c0cb492c533b0a4d14ef77cc0f78abccced5287d84a1a2011cfb81";
    const data = new Uint8Array([1, 2, 3]);

    const uploaded = await fileApi().upload(...at, data, { contentType: "image/png" });

    expect(uploaded).toEqual({ metadata: { fileSize: 3, sha256sum } });
    const { urlPath, ...metadata } = await fileApi().getMetadata(...at);
    expect(urlPath).toBe("/files/tailordb/main/Document/attachment/r-1");
    const lastUploadedAt = expect.any(String);
    expect(metadata).toEqual({ contentType: "image/png", fileSize: 3, sha256sum, lastUploadedAt });
    expect(Date.parse(metadata.lastUploadedAt!)).toBeGreaterThanOrEqual(before);
    await expect(fileApi().download(...at)).resolves.toEqual({ data, metadata });
    await expect(fileApi().downloadAsBase64(...at)).resolves.toEqual({ data: "AQID", metadata });
    const stream = await fileApi().downloadStream(...at);
    expect(stream.metadata).toEqual(metadata);
    await expect(readChunks(stream.body)).resolves.toEqual([data]);
  });

  test("copies the bytes it is given and the bytes it returns", async () => {
    using file = mockFile({ onUnhandled: "memory" });
    const bytes = new Uint8Array([1]);
    await fileApi().upload(...field, "bytes", bytes);
    await fileApi().upload(...field, "buffer", bytes.buffer);
    bytes[0] = 9;
    file.stored(...field).set("seed", { data: Buffer.from([1]) });

    for (const id of ["bytes", "buffer", "seed"]) {
      (await fileApi().download(...field, id)).data[0] = 9;
      const { body } = await fileApi().downloadStream(...field, id);
      for (const chunk of await readChunks(body)) chunk[0] = 9;
      const { data } = await fileApi().download(...field, id);
      expect(data).toStrictEqual(new Uint8Array([1]));
    }
  });

  test("answers for a record without a file as the Platform does", async () => {
    using _file = mockFile({ onUnhandled: "memory" });

    await expect(fileApi().getMetadata(...at)).resolves.toEqual({
      contentType: "",
      fileSize: 0,
      sha256sum: "",
      lastUploadedAt: "",
      urlPath: "/files/tailordb/main/Document/attachment/r-1",
    });
    await expect(fileApi().download(...at)).rejects.toThrow("file not found");
    await expect(fileApi().downloadAsBase64(...at)).rejects.toThrow("file not found");
    await expect(fileApi().downloadStream(...at)).rejects.toMatchObject({
      name: "TailorDBFileError",
      code: "STREAM_ERROR",
    });
    await expect(fileApi().delete(...at)).resolves.toBeUndefined();
  });

  test("delete removes the file of that field and record alone", async () => {
    using file = mockFile({ onUnhandled: "memory" });
    for (const id of ["r-1", "r-2"]) await fileApi().upload(...field, id, "text");
    const others: [string, string, string][] = [
      ["main", "Document", "preview"],
      ["main", "Report", "attachment"],
      ["archive", "Document", "attachment"],
    ];
    for (const other of others) await fileApi().upload(...other, "r-1", "text");

    await fileApi().delete(...at);

    expect([...file.stored(...field).keys()]).toEqual(["r-2"]);
    for (const other of others) expect([...file.stored(...other).keys()]).toEqual(["r-1"]);
  });

  test("download and downloadAsBase64 refuse a file over 10 MB, downloadStream does not", async () => {
    using file = mockFile({ onUnhandled: "memory" });
    const limit = 10 * 1024 * 1024;
    const data = new Uint8Array(limit + 1).map((_, i) => i % 251);
    file.stored(...field).set("r-1", { data: data.subarray(1) });
    file.stored(...field).set("large", { data });

    const base64 = await fileApi().downloadAsBase64(...at);
    expect(Buffer.from(base64.data, "base64").equals(data.subarray(1))).toBe(true);
    for (const method of ["download", "downloadAsBase64"] as const) {
      await expect(fileApi()[method](...field, "large")).rejects.toMatchObject({
        name: "TailorDBFileError",
        code: "FILE_TOO_LARGE",
      });
    }
    const chunks = await readChunks((await fileApi().downloadStream(...field, "large")).body);
    expect(chunks.length).toBeGreaterThan(1);
    expect(Buffer.concat(chunks).equals(data)).toBe(true);
  });

  test("a byte stream can pass on every chunk of a downloadStream", async () => {
    using file = mockFile({ onUnhandled: "memory" });
    const data = new Uint8Array(100 * 1024).map((_, i) => i % 251);
    file.stored(...field).set("r-1", { data });
    const reader = (await fileApi().downloadStream(...at)).body.getReader();
    const passedOn = new ReadableStream({
      type: "bytes",
      async pull(controller) {
        const { done, value } = await reader.read();
        if (done) controller.close();
        else controller.enqueue(value as Uint8Array<ArrayBuffer>);
      },
    });

    const chunks = await readChunks(passedOn);

    expect(chunks.length).toBeGreaterThan(1);
    expect(Buffer.concat(chunks).equals(data)).toBe(true);
  });

  test("refuses an upload over 100 MB and keeps the file there was", async () => {
    using file = mockFile({ onUnhandled: "memory" });
    const limit = 100 * 1024 * 1024;
    const data = new Uint8Array(limit + 1);
    const kept = { data: new Uint8Array([1]), contentType: "text/csv" };
    const files = file.stored(...field).set("r-1", kept);

    const name = "TailorDBFileError";
    const uploaded = fileApi().upload(...at, data);
    await expect(uploaded).rejects.toMatchObject({ name, code: "OPERATION_FAILED" });
    for (const source of [sourceOf([data]), sourceOf([data], new Error("source failed"))]) {
      const streamed = fileApi().uploadStream(...at, source);
      await expect(streamed).rejects.toMatchObject({ name, code: "STREAM_ERROR" });
    }
    expect(files.get("r-1")).toBe(kept);

    const { metadata } = await fileApi().uploadStream(...at, sourceOf([data.subarray(1)]));
    expect(metadata.fileSize).toBe(limit);
  });

  test("uploadStream joins the chunks, and without a contentType drops the one there was", async () => {
    using file = mockFile({ onUnhandled: "memory" });
    await fileApi().upload(...at, "é", { contentType: "text/plain" });
    expect(file.stored(...field).get("r-1")?.data).toEqual(new Uint8Array([195, 169]));

    const chunks = [new Uint8Array([1, 2]), new Uint8Array([3]).buffer];
    const { metadata } = await fileApi().uploadStream(...at, sourceOf(chunks));

    expect(metadata.fileSize).toBe(3);
    const contentType = "application/octet-stream";
    expect(file.stored(...field).get("r-1")).toMatchObject({
      data: new Uint8Array([1, 2, 3]),
      contentType,
    });
  });

  test.each([
    ["Text/Plain; charset=UTF-8", "Text/Plain; charset=UTF-8"],
    ["Application/X-WWW-Form-Urlencoded ; charset=UTF-8", "application/octet-stream"],
    [null as unknown as string, "application/octet-stream"],
    ["application/x-binary", "application/octet-stream"],
    ["application/binary", "application/octet-stream"],
    ["application/octet", "application/octet-stream"],
    ["binary", "application/octet-stream"],
    ["file", "application/octet-stream"],
    ["data", "application/octet-stream"],
  ])("keeps a file uploaded as %s as %s", async (contentType, kept) => {
    using _file = mockFile({ onUnhandled: "memory" });
    await fileApi().upload(...at, "a", { contentType });
    expect((await fileApi().getMetadata(...at)).contentType).toBe(kept);
  });

  test("uploadStream keeps each chunk of a source that reuses its buffer", async () => {
    using file = mockFile({ onUnhandled: "memory" });
    const chunk = new Uint8Array(1);
    let sent = 0;
    const source = new ReadableStream<ArrayBuffer>(
      {
        pull(controller) {
          if (sent === 3) return controller.close();
          chunk[0] = ++sent;
          controller.enqueue(chunk.buffer);
        },
      },
      { highWaterMark: 0 },
    );

    await fileApi().uploadStream(...at, source);

    expect(file.stored(...field).get("r-1")?.data).toEqual(new Uint8Array([1, 2, 3]));
  });

  test.each([
    { sent: [], kept: { data: new Uint8Array([1]), contentType: "text/csv" } },
    { sent: [9], kept: { data: new Uint8Array([9]), contentType: "text/plain" } },
  ])("uploadStream whose source fails after $sent keeps $kept.data", async ({ sent, kept }) => {
    using file = mockFile({ onUnhandled: "memory" });
    file.stored(...field).set("r-1", { data: new Uint8Array([1]), contentType: "text/csv" });
    const chunks = sent.map((byte) => new Uint8Array([byte]));
    const source = sourceOf(chunks, new Error("source failed"));

    await expect(
      fileApi().uploadStream(...at, source, { contentType: "text/plain" }),
    ).rejects.toMatchObject({ name: "TailorDBFileError", code: "STREAM_ERROR" });

    expect(file.stored(...field).get("r-1")).toMatchObject(kept);
  });

  test("a new upload has a later time than the file it replaces", async () => {
    using file = mockFile({ onUnhandled: "memory" });
    file.stored(...field).set("r-1", { data: new Uint8Array([1]) });
    const times = [(await fileApi().getMetadata(...at)).lastUploadedAt!];
    for (let i = 1; i < 20; i++) {
      await fileApi().upload(...at, "a");
      times.push((await fileApi().getMetadata(...at)).lastUploadedAt!);
    }
    expect([...new Set(times)].toSorted()).toEqual(times);
  });

  test("a configured result comes before the kept files", async () => {
    using file = mockFile({ onUnhandled: "memory" });
    file.stored(...field).set("r-1", { data: new Uint8Array([1]) });
    file.getMetadata.mockRejectedValueOnce(new Error("configured failure"));
    await expect(fileApi().getMetadata(...at)).rejects.toThrow("configured failure");

    file.enqueueResult({ fileSize: 100 });
    file.setResolver((method) => (method === "getMetadata" ? { fileSize: 200 } : null));
    await expect(fileApi().getMetadata(...at)).resolves.toEqual({ fileSize: 100 });
    await expect(fileApi().getMetadata(...at)).resolves.toEqual({ fileSize: 200 });
    expect((await fileApi().download(...at)).metadata.fileSize).toBe(1);
  });

  test("clear() keeps the files and reset() removes them", async () => {
    using file = mockFile({ onUnhandled: "memory" });
    const files = file.stored(...field);
    await fileApi().upload(...at, "kept");

    file.clear();
    expect((await fileApi().getMetadata(...at)).fileSize).toBe(4);

    file.reset();
    expect(files.size).toBe(0);
    expect((await fileApi().getMetadata(...at)).fileSize).toBe(0);
  });

  test("stored() throws when the mock keeps no files", () => {
    using file = mockFile();
    expect(() => file.stored(...field)).toThrow('onUnhandled: "memory"');
  });
});

test("fails with a TailorDBFileError where no environment installed the class", async () => {
  using _file = mockFile({ onUnhandled: "memory" });
  await expect(fileApi().downloadStream(...at)).rejects.toMatchObject({
    name: "TailorDBFileError",
    code: "STREAM_ERROR",
  });
});
