import { readFile } from "node:fs/promises";
import { resolveStaticPath } from "@tailor-platform/shared/static-path";
import * as path from "pathe";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
};

export async function serveSeedAsset(root: string, pathname: string): Promise<Response> {
  const resolved = resolveStaticPath(root, pathname === "/" ? "/index.html" : pathname);
  if (!resolved) return new Response("Not Found", { status: 404 });
  const { file } = resolved;
  try {
    return new Response(await readFile(file), {
      headers: {
        "content-type": TYPES[path.extname(file)] ?? "application/octet-stream",
        "cache-control": "no-cache",
      },
    });
  } catch {
    return new Response("Not Found", { status: 404 });
  }
}
