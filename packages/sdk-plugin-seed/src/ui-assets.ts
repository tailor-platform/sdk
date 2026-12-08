import { readFile } from "node:fs/promises";
import * as path from "pathe";

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};

export async function serveSeedAsset(root: string, pathname: string): Promise<Response> {
  const missing = () => new Response("Not Found", { status: 404 });
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return missing();
  }
  if (decoded !== "/" && !decoded.startsWith("/assets/")) return missing();
  const base = path.resolve(root);
  const file = path.resolve(base, `.${decoded === "/" ? "/index.html" : decoded}`);
  if (decoded.includes("\0") || !file.startsWith(`${base}/`)) return missing();
  try {
    return new Response(await readFile(file), {
      headers: {
        "content-type": CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream",
        "cache-control": "no-store",
      },
    });
  } catch {
    return missing();
  }
}
