import { fileURLToPath } from "node:url";
import { createStudioHandler } from "@lines-db/studio";
import { loadSeedContext } from "@tailor-platform/sdk/cli";
import * as path from "pathe";
import { listDatasetDirectories, resolveNoBase, selectDatasets } from "./datasets";
import { assertSeedDataDirectory } from "./jsonl";
import { serveSeedAsset } from "./ui-assets";
import type { DatasetSelection } from "./datasets";
import type { StudioHandler, StudioHandlerOptions } from "@lines-db/studio";
import type { SeedContext } from "@tailor-platform/sdk/cli";

interface SeedUiOptions {
  loadContext: () => Promise<SeedContext>;
  createStudio?: (options: StudioHandlerOptions) => Promise<StudioHandler>;
  clientDir?: string;
}

export interface SeedChoice {
  id: string;
  title: string;
}

export interface SeedSession {
  choices: SeedChoice[];
  token: string;
  baseUrl: string;
}

const clientDir = fileURLToPath(new URL("./client/", import.meta.url));
const NO_CACHE = { "cache-control": "no-store" };
const DATASET_PREFIX = "dataset-";

export function createSeedUiHandler(options: SeedUiOptions) {
  const studios = new Map<string, Promise<StudioHandler>>();
  let closed = false;
  let loadedContext: Promise<SeedContext> | undefined;

  function loadContext(): Promise<SeedContext> {
    loadedContext ??= options.loadContext().catch((error: unknown) => {
      loadedContext = undefined;
      throw error;
    });
    return loadedContext;
  }

  async function choices(context: SeedContext): Promise<SeedChoice[]> {
    const dataDir = path.join(context.distPath, "data");
    assertSeedDataDirectory(dataDir, { suggestGenerate: true });
    const names = new Set([
      ...listDatasetDirectories(dataDir),
      ...Object.keys(context.datasets ?? {}),
    ]);
    return [
      { id: "base", title: "Base data" },
      ...[...names].toSorted().map((name) => ({ id: `${DATASET_PREFIX}${name}`, title: name })),
    ];
  }

  async function studio(id: string, context: SeedContext): Promise<StudioHandler> {
    const existing = studios.get(id);
    if (existing) return existing;
    const dataDir = path.join(context.distPath, "data");
    const selection: DatasetSelection =
      id === "base"
        ? { names: [], dirs: [] }
        : selectDatasets(context, [id.slice(DATASET_PREFIX.length)]);
    const noBase = id !== "base" && resolveNoBase(undefined, context.defaults, selection, "open");
    const pending = (options.createStudio ?? createStudioHandler)({
      dataDir: [...(noBase ? [] : [dataDir]), ...selection.dirs],
      schemaDir: dataDir,
      writeFilledValues: "primaryKey",
      frameAncestors: "self",
    });
    studios.set(id, pending);
    try {
      return await pending;
    } catch (error) {
      studios.delete(id);
      throw error;
    }
  }

  const handler = async (
    request: Request,
    { basePath }: { basePath: string },
  ): Promise<Response> => {
    if (closed) return new Response("Service Unavailable", { status: 503 });
    const url = new URL(request.url);
    if (url.pathname === "/" || url.pathname.startsWith("/assets/")) {
      if (!["GET", "HEAD"].includes(request.method)) {
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
      }
      const response = await serveSeedAsset(options.clientDir ?? clientDir, url.pathname);
      return request.method === "HEAD"
        ? new Response(null, { status: response.status, headers: response.headers })
        : response;
    }
    const api = /^\/data\/([^/]+)(\/api\/.*)$/.exec(url.pathname);
    if (url.pathname !== "/session" && !api) return new Response("Not Found", { status: 404 });
    if (url.pathname === "/session" && request.method !== "GET") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET" } });
    }
    try {
      const context = await loadContext();
      const available = await choices(context);
      const id = api ? decodeURIComponent(api[1]!) : (url.searchParams.get("dataset") ?? "base");
      if (!available.some((choice) => choice.id === id)) {
        return Response.json(
          { message: "Unknown seed dataset." },
          { status: 404, headers: NO_CACHE },
        );
      }
      if (closed) return new Response("Service Unavailable", { status: 503 });
      const current = await studio(id, context);
      if (!api) {
        return Response.json(
          {
            choices: available,
            token: current.token,
            baseUrl: `${basePath}data/${encodeURIComponent(id)}/`,
          } satisfies SeedSession,
          { headers: NO_CACHE },
        );
      }
      url.pathname = api[2]!;
      return await current.fetch(new Request(url, request));
    } catch (error) {
      return Response.json(
        { message: error instanceof Error ? error.message : String(error) },
        {
          status: 400,
          headers: NO_CACHE,
        },
      );
    }
  };

  return Object.assign(handler, {
    close: async () => {
      closed = true;
      await Promise.all(
        [...studios.values()].map(async (pending) => {
          const current = await pending.catch(() => undefined);
          await current?.close();
        }),
      );
      studios.clear();
    },
  });
}

export default createSeedUiHandler({
  loadContext: () => loadSeedContext({ allowSharedTableNames: true }),
});
