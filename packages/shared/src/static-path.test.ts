import { describe, expect, test } from "vitest";
import { resolveStaticPath } from "./static-path";

const root = "/srv/client";

describe("resolveStaticPath", () => {
  test("resolves a URL path below the root and returns it decoded", () => {
    expect(resolveStaticPath(root, "/assets/app%20x.js")).toEqual({
      decoded: "/assets/app x.js",
      file: "/srv/client/assets/app x.js",
    });
  });

  test("takes a path without a leading slash as relative to the root", () => {
    expect(resolveStaticPath(root, "assets/app.js")?.file).toBe("/srv/client/assets/app.js");
  });

  test("resolves the root itself", () => {
    expect(resolveStaticPath(root, "/")?.file).toBe(root);
  });

  test("accepts a root with a trailing slash or dot segments", () => {
    expect(resolveStaticPath("/srv/./client/", "/a.js")?.file).toBe("/srv/client/a.js");
  });

  test.each([
    "/../secret.txt",
    "/%2e%2e/secret.txt",
    "/%2E%2E/secret.txt",
    "/assets/../../secret.txt",
    "../secret.txt",
    "/..%2fsecret.txt",
    "/../client-other/a.js",
  ])("rejects a path that leaves the root (%s)", (pathname) => {
    expect(resolveStaticPath(root, pathname)).toBeUndefined();
  });

  test("keeps a path that goes up and back down inside the root", () => {
    expect(resolveStaticPath(root, "/assets/../a.js")?.file).toBe("/srv/client/a.js");
  });

  test("serves files below a filesystem root directory", () => {
    expect(resolveStaticPath("/", "/index.html")?.file).toBe("/index.html");
    expect(resolveStaticPath("/", "/a/b.js")?.file).toBe("/a/b.js");
    expect(resolveStaticPath("/", "/../etc/passwd")?.file).toBe("/etc/passwd");
  });

  test("rejects a NUL character, however it is written", () => {
    expect(resolveStaticPath(root, "/%00")).toBeUndefined();
    expect(resolveStaticPath(root, "/a\0.js")).toBeUndefined();
  });

  test("rejects a malformed percent sequence", () => {
    expect(resolveStaticPath(root, "/%E0%A4%A")).toBeUndefined();
  });
});

describe("every combination of path parts", () => {
  const parts = ["", ".", "..", "a", "%2e%2e", "%2500", "client-other", "..%2f", "%00", "%"];
  const separators = ["/", "//", "\\", "%2f", "%5c"];
  const pathnames = ["", "/"].flatMap((lead) =>
    parts.flatMap((a) =>
      separators.flatMap((s1) =>
        parts.flatMap((b) =>
          separators.flatMap((s2) => parts.map((c) => `${lead}${a}${s1}${b}${s2}${c}`)),
        ),
      ),
    ),
  );

  test("a path resolves to the root or a file below it, with no NUL, or to nothing", () => {
    const leaked = pathnames.filter((pathname) => {
      const resolved = resolveStaticPath(root, pathname);
      return (
        resolved !== undefined &&
        (resolved.decoded.includes("\0") ||
          resolved.file.split("/").includes("..") ||
          !(resolved.file === root || resolved.file.startsWith(`${root}/`)))
      );
    });
    expect(leaked).toEqual([]);
  });
});
