import { fileURLToPath } from "node:url";
import { createStudioHandler } from "@lines-db/studio";
import { canPrompt, listProfileInfos, loadSeedContext, prompt } from "@tailor-platform/sdk/cli";
import { selectionArgs, selectionEnv } from "@tailor-platform/shared/workspace-selection";
import * as path from "pathe";
import { runSeedApplyProcess } from "./apply-process";
import { listDatasetDirectories, resolveNoBase, selectDatasets } from "./datasets";
import { assertSeedDataDirectory } from "./jsonl";
import { serveSeedAsset } from "./ui-assets";
import type { SeedApplyProcessInput, SeedApplyProcessResult } from "./apply-process";
import type { DatasetSelection } from "./datasets";
import type { StudioHandler, StudioHandlerOptions } from "@lines-db/studio";
import type { SeedContext } from "@tailor-platform/sdk/cli";

interface SeedUiOptions {
  loadContext: () => Promise<SeedContext>;
  createStudio?: (options: StudioHandlerOptions) => Promise<StudioHandler>;
  clientDir?: string;
  loadOnStart?: boolean;
  listProfiles?: () => Promise<SeedProfile[]>;
  runApply?: (input: SeedApplyProcessInput) => Promise<SeedApplyProcessResult>;
  runValidate?: (input: SeedApplyProcessInput) => Promise<SeedApplyProcessResult>;
  confirmStop?: () => Promise<boolean>;
}

interface SeedSelection {
  profile?: string;
  workspaceId?: string;
}

interface SeedProfile {
  name: string;
  workspaceId: string;
  permission: "write" | "read";
}

export interface SeedApplyTarget {
  profile?: string;
  workspaceId?: string;
  canApply: boolean;
  reason?: string;
  truncates: boolean;
  noBase: boolean;
}

export interface SeedApplyResponse {
  success: boolean;
  stage?: "validate";
  exitCode: number | null;
  output: string;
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

const confirmStopInTerminal = async () =>
  !canPrompt() ||
  prompt.confirm({
    message:
      "A seed apply is still running. Stop it now? The target tables may be left empty or half-filled. Answer no to wait for it to finish.",
    default: false,
  });
const DATASET_PREFIX = "dataset-";

export function createSeedUiHandler(options: SeedUiOptions) {
  const studios = new Map<string, Promise<StudioHandler>>();
  let closed = false;
  let loadedContext: Promise<SeedContext> | undefined;
  let running: Promise<unknown> | undefined;
  const stopApply = new AbortController();
  const listProfiles = options.listProfiles ?? (() => listProfileInfos());
  const runApply = options.runApply ?? runSeedApplyProcess;
  const runValidate = options.runValidate ?? runSeedApplyProcess;
  const confirmStop = options.confirmStop ?? confirmStopInTerminal;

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

  async function describeApply(selection: SeedSelection): Promise<SeedApplyTarget> {
    if (!selection.profile) {
      return {
        canApply: false,
        truncates: false,
        noBase: false,
        reason: "Select a profile in the header to apply to its workspace.",
      };
    }
    const profile = (await listProfiles()).find(
      (candidate) => candidate.name === selection.profile,
    );
    if (!profile) {
      return {
        profile: selection.profile,
        canApply: false,
        truncates: false,
        noBase: false,
        reason: `The profile "${selection.profile}" was not found.`,
      };
    }
    const target = { profile: profile.name, workspaceId: profile.workspaceId };
    if (profile.permission === "read") {
      return {
        ...target,
        canApply: false,
        truncates: false,
        noBase: false,
        reason: `The profile "${profile.name}" is read-only.`,
      };
    }
    const context = await loadContext();
    return {
      ...target,
      canApply: true,
      truncates: context.defaults?.truncate === true,
      noBase: context.defaults?.noBase === true,
    };
  }

  async function applyRequest(request: Request, selection: SeedSelection): Promise<Response> {
    const refuse = (status: number, message: string) =>
      Response.json({ message }, { status, headers: NO_CACHE });
    if (request.method === "GET") {
      return Response.json(await describeApply(selection), { headers: NO_CACHE });
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, POST" } });
    }
    const body = (await request.json().catch(() => undefined)) as
      | { dataset?: unknown; profile?: unknown; workspaceId?: unknown; token?: unknown }
      | undefined;
    if (typeof body?.dataset !== "string" || typeof body.profile !== "string") {
      return refuse(400, "The request needs a dataset and a profile.");
    }
    if (!selection.profile) return refuse(400, "No profile is selected.");
    if (body.profile !== selection.profile) {
      return refuse(
        409,
        `The selected profile is now "${selection.profile}", not "${body.profile}". Check it and apply again.`,
      );
    }
    const target = await describeApply(selection);
    if (!target.canApply) return refuse(403, target.reason ?? "This profile cannot be applied to.");
    if (body.workspaceId !== target.workspaceId) {
      return refuse(
        409,
        `The profile "${target.profile}" now points to another workspace than the one confirmed. Check it and apply again.`,
      );
    }
    const context = await loadContext();
    if (closed) return refuse(503, "Studio is shutting down.");
    if (!(await choices(context)).some((choice) => choice.id === body.dataset)) {
      return refuse(404, "Unknown seed dataset.");
    }
    if (closed) return refuse(503, "Studio is shutting down.");
    if ((await studio(body.dataset, context)).token !== body.token) {
      return refuse(401, "This page holds no token of this run. Reload it to get one.");
    }
    if (closed) return refuse(503, "Studio is shutting down.");
    if (running) return refuse(409, "An apply is already running.");
    const scope =
      body.dataset === "base"
        ? ["--no-base=false"]
        : [
            ...selectDatasets(context, [body.dataset.slice(DATASET_PREFIX.length)]).names.map(
              (name) => `--dataset=${name}`,
            ),
            `--no-base=${target.noBase}`,
          ];
    const env = selectionEnv(selection);
    const run = (async () => {
      const checked = await runValidate({
        args: ["validate", ...scope],
        env,
        signal: stopApply.signal,
      });
      if (checked.exitCode !== 0) return { ...checked, stage: "validate" as const };
      if (stopApply.signal.aborted) return { exitCode: null, output: checked.output };
      return runApply({
        args: [
          "apply",
          ...selectionArgs(selection),
          `--workspace-id=${target.workspaceId}`,
          "--yes",
          `--truncate=${target.truncates}`,
          ...scope,
        ],
        env,
        signal: stopApply.signal,
      });
    })();
    running = run;
    try {
      const result = await run;
      return Response.json(
        {
          success: result.exitCode === 0,
          ...("stage" in result ? { stage: result.stage } : {}),
          exitCode: result.exitCode,
          output: result.output,
        },
        { headers: NO_CACHE },
      );
    } finally {
      running = undefined;
    }
  }

  async function openInOrder(): Promise<void> {
    const context = await loadContext();
    for (const choice of await choices(context)) {
      if (closed) return;
      await studio(choice.id, context);
    }
  }

  const handler = async (
    request: Request,
    { basePath, getSelection }: { basePath: string; getSelection?: () => SeedSelection },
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
    if (url.pathname === "/apply") {
      try {
        return await applyRequest(request, getSelection?.() ?? {});
      } catch (error) {
        return Response.json(
          { message: error instanceof Error ? error.message : String(error) },
          { status: 400, headers: NO_CACHE },
        );
      }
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

  if (options.loadOnStart) {
    // A failed start is retried by the first request, which reports the error to the page.
    openInOrder().catch(() => {});
  }

  return Object.assign(handler, {
    close: async () => {
      closed = true;
      const active = running;
      if (active) {
        if (await confirmStop()) stopApply.abort();
        await active.catch(() => {});
      }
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
  loadContext: () => loadSeedContext({ allowSharedTableNames: true, allowSeveralIdps: true }),
  loadOnStart: true,
});
