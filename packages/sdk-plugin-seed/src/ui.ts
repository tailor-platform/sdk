import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createStudioHandler } from "@lines-db/studio";
import { loadSeedContext } from "@tailor-platform/sdk/cli";
import * as path from "pathe";
import { selectDatasets } from "./datasets";
import { assertSeedDataDirectory } from "./jsonl";
import { serveSeedAsset } from "./ui-assets";

interface SeedUiOptions {
  clientDir: string;
}

type StudioHandler = Awaited<ReturnType<typeof createStudioHandler>>;

export function createSeedUiHandler(options: SeedUiOptions) {
  const studios = new Map<string, { id: number; studio: Promise<StudioHandler> }>();
  let closed = false;
  let nextId = 0;

  const handler = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const route = /^\/data\/(\d+)(\/api\/.*)$/.exec(url.pathname);
    if (route) {
      const entry = [...studios.values()].find(({ id }) => String(id) === route[1]);
      if (!entry || closed) return new Response("Not Found", { status: 404 });
      const studio = await entry.studio;
      url.pathname = route[2]!;
      return studio.fetch(new Request(url, request));
    }
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
    }
    if (url.pathname === "/session") {
      if (closed) return new Response("Studio is closed", { status: 503 });
      try {
        const context = await loadSeedContext({ allowSharedTableNames: true });
        if (closed) return new Response("Studio is closed", { status: 503 });
        const dataDir = path.join(context.distPath, "data");
        assertSeedDataDirectory(dataDir, { suggestGenerate: true });
        const directories = (await readdir(dataDir, { withFileTypes: true }))
          .filter((entry) => entry.isDirectory() && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(entry.name))
          .map((entry) => entry.name);
        const datasets = [
          ...new Set([...directories, ...Object.keys(context.datasets ?? {})]),
        ].toSorted();
        if (closed) return new Response("Studio is closed", { status: 503 });
        const selected = url.searchParams.get("dataset") ?? "";
        const selection = selectDatasets(context, selected ? [selected] : []);
        const key = JSON.stringify([dataDir, selection.dirs]);
        let entry = studios.get(key);
        if (!entry) {
          entry = {
            id: nextId++,
            studio: createStudioHandler({
              dataDir: selection.dirs.length ? [dataDir, ...selection.dirs] : dataDir,
              ...(selection.dirs.length ? { schemaDir: dataDir } : {}),
              writeFilledValues: "primaryKey",
              frameAncestors: "self",
            }),
          };
          studios.set(key, entry);
        }
        let studio: StudioHandler;
        try {
          studio = await entry.studio;
        } catch (error) {
          studios.delete(key);
          throw error;
        }
        if (closed) {
          await studio.close();
          return new Response("Studio is closed", { status: 503 });
        }
        return Response.json(
          { token: studio.token, baseUrl: `data/${entry.id}/`, selected, datasets },
          { headers: { "cache-control": "no-store" } },
        );
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 400, headers: { "cache-control": "no-store" } },
        );
      }
    }
    const response = await serveSeedAsset(options.clientDir, url.pathname);
    return request.method === "HEAD"
      ? new Response(null, { status: response.status, headers: response.headers })
      : response;
  };

  return Object.assign(handler, {
    close: async () => {
      closed = true;
      await Promise.all(
        [...studios.values()].map(({ studio }) =>
          studio.then(
            (value) => value.close(),
            () => {},
          ),
        ),
      );
    },
  });
}

export default createSeedUiHandler({
  clientDir: fileURLToPath(new URL("./client", import.meta.url)),
});
