import { expect, test } from "vitest";
import { mockFile, mockIdp } from "../mock";

test("mockFile() keeps files without the globals the environment removes", async () => {
  using _file = mockFile({ onUnhandled: "memory" });
  const { file } = tailordb;
  const at = ["main", "Document", "attachment", "r-1"] as const;
  await file.upload(...at, "text", { contentType: "text/plain" });

  const { body, metadata } = await file.downloadStream(...at);
  await file.uploadStream("main", "Document", "attachment", "r-2", body, {
    contentType: metadata.contentType,
  });

  const copy = await file.downloadAsBase64("main", "Document", "attachment", "r-2");
  expect(atob(copy.data)).toBe("text");
  expect(copy.metadata).toMatchObject({
    contentType: "text/plain",
    fileSize: 4,
    sha256sum: "982d9e3eb996f559e633f4d194def3761d909f5a3b647d1a851fead67c32c9d1",
  });
  await expect(file.downloadStream("main", "Document", "attachment", "r-3")).rejects.toBeInstanceOf(
    TailorDBFileError,
  );
});

test("mockIdp() keeps users", async () => {
  using idp = mockIdp({ onUnhandled: "memory" });
  const client = new tailor.idp.Client({ namespace: "people" });
  const { id } = await client.createUser({ name: "alice" });
  await client.updateUser({ id, disabled: true });
  await expect(client.userByName("alice")).resolves.toMatchObject({ id, disabled: true });
  expect(idp.stored("people").size).toBe(1);
});
