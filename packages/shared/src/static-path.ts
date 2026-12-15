import * as path from "pathe";

export interface ResolvedStaticPath {
  /** The URL path after percent-decoding, as the caller sees it. */
  decoded: string;
  /** Absolute file path, at or below the root. */
  file: string;
}

/**
 * Map a URL path to a file below `root`.
 * @param root - Directory the files are served from
 * @param pathname - Percent-encoded URL path, with or without a leading slash
 * @returns The decoded path and the file, or undefined when the path is malformed, holds a NUL character or leaves `root`
 */
export function resolveStaticPath(root: string, pathname: string): ResolvedStaticPath | undefined {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return undefined;
  }
  if (decoded.includes("\0")) return undefined;
  const base = path.resolve(root);
  const file = path.resolve(base, `.${decoded.startsWith("/") ? decoded : `/${decoded}`}`);
  const prefix = base.endsWith("/") ? base : `${base}/`;
  if (file !== base && !file.startsWith(prefix)) return undefined;
  return { decoded, file };
}
