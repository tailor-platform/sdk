import { readFile } from "node:fs/promises";
import * as path from "pathe";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
};

export async function serveSeedAsset(root: string, pathname: string): Promise<Response> {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return new Response("Not Found", { status: 404 });
  }
  const base = path.resolve(root);
  const file = path.resolve(base, `.${decoded === "/" ? "/index.html" : decoded}`);
  if (decoded.includes("\0") || !file.startsWith(`${base}/`)) {
    return new Response("Not Found", { status: 404 });
  }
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
