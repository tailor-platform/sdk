import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createStudioClient } from "@lines-db/studio/client";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createSeedUiHandler } from "./ui";
import type { SeedApplyProcessInput, SeedApplyProcessResult } from "./apply-process";
import type { SeedSession } from "./ui";
import type { SeedContext } from "@tailor-platform/sdk/cli";
import type { Mock } from "vitest";

let root: string;
let data: string;
let handler: ReturnType<typeof createSeedUiHandler>;
let context: SeedContext;
const ctx = { basePath: "/plugins/seed/" };
const request = (pathname: string, init?: RequestInit) =>
  handler(new Request(`http://localhost${pathname}`, init), ctx);

beforeEach(() => {
  root = tempDirForTest("seed-ui-");
  data = path.join(root, "data");
  mkdirSync(path.join(data, "sample"), { recursive: true });
  mkdirSync(path.join(root, "client", "assets"), { recursive: true });
  writeFileSync(path.join(root, "client", "index.html"), '<div id="root"></div>');
  writeFileSync(path.join(root, "client", "assets", "main.js"), "export {};");
  writeFileSync(path.join(data, "Item.jsonl"), '{"id":"base","name":"Base"}\n');
  writeFileSync(path.join(data, "sample", "Item.jsonl"), '{"id":"extra","name":"Extra"}\n');
  writeFileSync(
    path.join(data, "Item.schema.ts"),
    `
import { defineSchema } from ${JSON.stringify(import.meta.resolve("lines-db"))};
export const schema = defineSchema({
  "~standard": {
    version: 1,
    vendor: "test",
    validate: (value) => typeof value.name === "string"
      ? { value }
      : { issues: [{ message: "name must be a string", path: ["name"] }] },
  },
}, { primaryKey: "id" });
`,
  );
  context = {
    distPath: root,
    datasets: { combined: ["sample"] },
    idpUser: null,
    namespaces: [
      {
        namespace: "db",
        types: ["Item"],
        dependencies: { Item: [] },
        selfRefTypes: [],
        requiredFields: { Item: [] },
      },
    ],
  } as unknown as SeedContext;
  handler = createSeedUiHandler({
    loadContext: async () => context,
    clientDir: path.join(root, "client"),
  });
});

afterEach(async () => {
  await handler.close();
});

async function clientFor(dataset = "base") {
  const response = await request(`/session?dataset=${dataset}`);
  expect(response.status).toBe(200);
  const session = (await response.json()) as SeedSession;
  const client = createStudioClient({
    token: session.token,
    baseUrl: `http://localhost${session.baseUrl}`,
    fetch: (async (input, init) => {
      const forwarded = new Request(input, init);
      const url = new URL(forwarded.url);
      url.pathname = url.pathname.replace(/^\/plugins\/seed/, "");
      return handler(new Request(url, forwarded), ctx);
    }) as typeof fetch,
  });
  return { client, session };
}

test("serves the frame and its assets without loading the seed configuration", async () => {
  const loadContext = vi.fn();
  const page = createSeedUiHandler({ loadContext, clientDir: path.join(root, "client") });
  expect(await (await page(new Request("http://localhost/"), ctx)).text()).toContain('id="root"');
  expect(
    (await page(new Request("http://localhost/assets/main.js"), ctx)).headers.get("content-type"),
  ).toContain("javascript");
  expect(loadContext).not.toHaveBeenCalled();
  await page.close();
});

test("lists base data, dataset directories and configured combinations", async () => {
  const { session, client } = await clientFor();
  expect(session.choices).toEqual([
    { id: "base", title: "Base data" },
    { id: "dataset-combined", title: "combined" },
    { id: "dataset-sample", title: "sample" },
  ]);
  expect(session.baseUrl).toBe("/plugins/seed/data/base/");
  expect((await client.rows("Item")).rows.map((row) => row.id)).toEqual(["base"]);
});

test("lists a symlinked dataset directory and skips a dangling link", async () => {
  symlinkSync(path.join(data, "sample"), path.join(data, "linked"));
  symlinkSync(path.join(root, "missing"), path.join(data, "dangling"));
  const { session } = await clientFor();
  expect(session.choices.map((choice) => choice.id)).toEqual([
    "base",
    "dataset-combined",
    "dataset-linked",
    "dataset-sample",
  ]);
});

test("validates edits before saving and writes changes to each row's source file", async () => {
  const { client } = await clientFor("dataset-combined");
  expect((await client.rows("Item")).rows).toHaveLength(2);
  const baseBefore = readFileSync(path.join(data, "Item.jsonl"), "utf8");
  await expect(
    client.save("Item", {
      inserts: [],
      deletes: [],
      updates: [{ key: "extra", changes: { name: 42 } }],
    }),
  ).rejects.toBeDefined();
  expect(readFileSync(path.join(data, "sample", "Item.jsonl"), "utf8")).toContain('"Extra"');
  await client.save("Item", {
    inserts: [],
    deletes: [],
    updates: [{ key: "extra", changes: { name: "Edited" } }],
  });
  expect(readFileSync(path.join(data, "Item.jsonl"), "utf8")).toBe(baseBefore);
  expect(JSON.parse(readFileSync(path.join(data, "sample", "Item.jsonl"), "utf8"))).toEqual({
    id: "extra",
    name: "Edited",
  });
  await client.save("Item", {
    inserts: [],
    deletes: [],
    updates: [{ key: "base", changes: { name: "Updated base" } }],
  });
  expect(JSON.parse(readFileSync(path.join(data, "Item.jsonl"), "utf8")).name).toBe("Updated base");
});

test("reuses a session and enforces its token on API requests", async () => {
  const first = await clientFor();
  expect((await clientFor()).session.token).toBe(first.session.token);
  expect((await request("/data/base/api/tables")).status).toBe(401);
  const other = await clientFor("dataset-sample");
  expect(other.session.token).not.toBe(first.session.token);
});

test("rejects unknown datasets, routes and unsupported methods", async () => {
  expect((await request("/session?dataset=dataset-missing")).status).toBe(404);
  expect((await request("/session?dataset=dataset-..%2F..")).status).toBe(404);
  expect((await request("/missing")).status).toBe(404);
  expect((await request("/session", { method: "POST" })).status).toBe(405);
  expect((await request("/", { method: "POST" })).status).toBe(405);
  expect(await (await request("/", { method: "HEAD" })).text()).toBe("");
  expect((await request("/assets/%00bad")).status).toBe(404);
});

test("reports configuration failures", async () => {
  const loadContext = vi.fn().mockRejectedValueOnce(new Error("Generate seed data first"));
  const broken = createSeedUiHandler({ loadContext });
  const response = await broken(new Request("http://localhost/session"), ctx);
  expect(response.status).toBe(400);
  expect(await response.json()).toEqual({ message: "Generate seed data first" });
  await broken.close();
});

test("closes created studios and rejects later requests", async () => {
  await clientFor();
  await handler.close();
  expect((await request("/session")).status).toBe(503);
});

test("adds and deletes records in the selected dataset", async () => {
  const { client } = await clientFor("dataset-sample");
  await client.save("Item", {
    inserts: [{ id: "new", name: "New" }],
    insertDataDirs: [path.join(data, "sample")],
    updates: [],
    deletes: ["extra"],
  });
  expect(JSON.parse(readFileSync(path.join(data, "sample", "Item.jsonl"), "utf8"))).toEqual({
    id: "new",
    name: "New",
  });
  expect(JSON.parse(readFileSync(path.join(data, "Item.jsonl"), "utf8"))).toEqual({
    id: "base",
    name: "Base",
  });
});

test("opens a dataset without the base data when defaults.noBase is set, and base data as it is", async () => {
  const createStudio = vi.fn().mockResolvedValue({ token: "t", fetch: vi.fn(), close: vi.fn() });
  const withNoBase = createSeedUiHandler({
    loadContext: async () =>
      ({
        distPath: root,
        datasets: {},
        idpUser: null,
        namespaces: [
          {
            namespace: "db",
            types: ["Item"],
            dependencies: { Item: [] },
            selfRefTypes: [],
            requiredFields: { Item: [] },
          },
        ],
        defaults: { noBase: true },
      }) as unknown as SeedContext,
    createStudio,
    clientDir: path.join(root, "client"),
  });
  await withNoBase(new Request("http://localhost/session?dataset=dataset-sample"), ctx);
  expect(createStudio).toHaveBeenLastCalledWith(
    expect.objectContaining({ dataDir: [path.join(data, "sample")], schemaDir: data }),
  );
  await withNoBase(new Request("http://localhost/session?dataset=base"), ctx);
  expect(createStudio).toHaveBeenLastCalledWith(expect.objectContaining({ dataDir: [data] }));
  await withNoBase.close();
});

test("ends open event streams when the handler closes", async () => {
  const { session } = await clientFor();
  const events = await request("/data/base/api/events", {
    headers: { authorization: `Bearer ${session.token}`, origin: "http://localhost" },
  });
  const reader = events.body!.getReader();
  await reader.read();
  await handler.close();
  let next = await reader.read();
  while (!next.done) next = await reader.read();
  expect(next.done).toBe(true);
});

test("does not create a studio after shutdown while the config is loading", async () => {
  let finish!: (context: SeedContext) => void;
  const createStudio = vi.fn();
  const pending = createSeedUiHandler({
    loadContext: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    createStudio,
  });
  const response = pending(new Request("http://localhost/session"), ctx);
  await pending.close();
  finish({ distPath: root, datasets: {} } as SeedContext);
  expect((await response).status).toBe(503);
  expect(createStudio).not.toHaveBeenCalled();
});

const fakeStudio = () => ({ token: "t", fetch: vi.fn(), close: vi.fn() });

test("opens the base data first and then each dataset as soon as the handler is created", async () => {
  const createStudio = vi.fn().mockImplementation(async () => fakeStudio());
  const eager = createSeedUiHandler({
    loadContext: async () => context,
    createStudio,
    loadOnStart: true,
    clientDir: path.join(root, "client"),
  });
  await vi.waitFor(() => expect(createStudio).toHaveBeenCalledTimes(3));
  expect(createStudio.mock.calls[0]![0].dataDir).toEqual([data]);
  await eager.close();
});

test("answers a session from what the start already opened", async () => {
  const createStudio = vi.fn().mockImplementation(async () => fakeStudio());
  const eager = createSeedUiHandler({
    loadContext: async () => context,
    createStudio,
    loadOnStart: true,
    clientDir: path.join(root, "client"),
  });
  await vi.waitFor(() => expect(createStudio).toHaveBeenCalledTimes(3));
  const response = await eager(new Request("http://localhost/session?dataset=base"), ctx);
  expect(response.status).toBe(200);
  expect(createStudio).toHaveBeenCalledTimes(3);
  await eager.close();
});

test("loads nothing before the first request unless asked to load on start", async () => {
  const createStudio = vi.fn().mockImplementation(async () => fakeStudio());
  const loadContext = vi.fn().mockResolvedValue(context);
  const lazy = createSeedUiHandler({ loadContext, createStudio });
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(loadContext).not.toHaveBeenCalled();
  expect(createStudio).not.toHaveBeenCalled();
  await lazy.close();
});

test("tries again on the first request when loading on start failed", async () => {
  const loadContext = vi
    .fn()
    .mockRejectedValueOnce(new Error("Generate seed data first"))
    .mockResolvedValue(context);
  const eager = createSeedUiHandler({
    loadContext,
    loadOnStart: true,
    clientDir: path.join(root, "client"),
  });
  await vi.waitFor(() => expect(loadContext).toHaveBeenCalledTimes(1));
  const response = await eager(new Request("http://localhost/session?dataset=base"), ctx);
  expect(response.status).toBe(200);
  expect(loadContext).toHaveBeenCalledTimes(2);
  await eager.close();
});

test("opens no more datasets once it is closed", async () => {
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const createStudio = vi.fn().mockImplementation(async () => {
    await gate;
    return fakeStudio();
  });
  const eager = createSeedUiHandler({
    loadContext: async () => context,
    createStudio,
    loadOnStart: true,
    clientDir: path.join(root, "client"),
  });
  await vi.waitFor(() => expect(createStudio).toHaveBeenCalledTimes(1));
  const closing = eager.close();
  release();
  await closing;
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(createStudio).toHaveBeenCalledTimes(1);
});

type RunApply = (input: SeedApplyProcessInput) => Promise<SeedApplyProcessResult>;

const profiles = [
  { name: "dev", workspaceId: "ws-dev", permission: "write" as const },
  { name: "viewer", workspaceId: "ws-viewer", permission: "read" as const },
];

function applyingHandler(
  selection: { profile?: string; workspaceId?: string },
  options: {
    runApply?: Mock<RunApply>;
    truncate?: boolean;
    noBase?: boolean;
    confirmStop?: () => Promise<boolean>;
    listProfiles?: () => Promise<(typeof profiles)[number][]>;
    runValidate?: Mock<RunApply>;
  } = {},
) {
  const runApply =
    options.runApply ??
    vi.fn<RunApply>().mockResolvedValue({ exitCode: 0, output: "Seed data generation completed" });
  const runValidate =
    options.runValidate ?? vi.fn<RunApply>().mockResolvedValue({ exitCode: 0, output: "valid" });
  const applying = createSeedUiHandler({
    loadContext: async () =>
      ({
        ...context,
        defaults: { truncate: options.truncate, noBase: options.noBase },
      }) as SeedContext,
    listProfiles: options.listProfiles ?? (async () => profiles),
    runApply,
    runValidate,
    confirmStop: options.confirmStop,
    clientDir: path.join(root, "client"),
  });
  const call = (pathname: string, init?: RequestInit) =>
    applying(new Request(`http://localhost${pathname}`, init), {
      basePath: "/plugins/seed/",
      getSelection: () => selection,
    });
  const tokenOf = async (dataset = "base") =>
    ((await (await call(`/session?dataset=${dataset}`)).json()) as SeedSession).token;
  const post = async (body: Record<string, unknown>) =>
    call("/apply", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: "ws-dev", ...body }),
    });
  return { applying, call, post, tokenOf, runApply, runValidate };
}

test("describes the profile an apply would go to", async () => {
  const { applying, call } = applyingHandler({ profile: "dev", workspaceId: "ws-dev" });
  expect(await (await call("/apply")).json()).toEqual({
    profile: "dev",
    workspaceId: "ws-dev",
    canApply: true,
    truncates: false,
    noBase: false,
  });
  await applying.close();
});

test("cannot apply without a profile, or with a read-only one", async () => {
  const none = applyingHandler({});
  expect(await (await none.call("/apply")).json()).toMatchObject({ canApply: false });
  expect(((await (await none.call("/apply")).json()) as { reason: string }).reason).toContain(
    "profile",
  );
  const readOnly = applyingHandler({ profile: "viewer", workspaceId: "ws-viewer" });
  const target = (await (await readOnly.call("/apply")).json()) as {
    canApply: boolean;
    reason: string;
  };
  expect(target.canApply).toBe(false);
  expect(target.reason).toContain("read-only");
  await none.applying.close();
  await readOnly.applying.close();
});

test("says the apply truncates when the seed configuration defaults truncate to true", async () => {
  const { applying, call } = applyingHandler(
    { profile: "dev", workspaceId: "ws-dev" },
    { truncate: true },
  );
  expect(await (await call("/apply")).json()).toMatchObject({ canApply: true, truncates: true });
  await applying.close();
});

test("applies the dataset to the selected profile with the selection's environment", async () => {
  const { applying, post, tokenOf, runApply } = applyingHandler({
    profile: "dev",
    workspaceId: "ws-dev",
  });
  const token = await tokenOf("dataset-sample");
  const response = await post({ dataset: "dataset-sample", profile: "dev", token });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    success: true,
    exitCode: 0,
    output: "Seed data generation completed",
  });
  expect(runApply).toHaveBeenCalledWith(
    expect.objectContaining({
      args: [
        "apply",
        "--profile=dev",
        "--workspace-id=ws-dev",
        "--yes",
        "--truncate=false",
        "--dataset=sample",
        "--no-base=false",
      ],
    }),
  );
  await applying.close();
});

test("applies the base data alone without naming a dataset", async () => {
  const { applying, post, tokenOf, runApply } = applyingHandler({ profile: "dev" });
  const token = await tokenOf();
  await post({ dataset: "base", profile: "dev", token });
  expect(runApply).toHaveBeenCalledWith(
    expect.objectContaining({
      args: [
        "apply",
        "--profile=dev",
        "--workspace-id=ws-dev",
        "--yes",
        "--truncate=false",
        "--no-base=false",
      ],
    }),
  );
  await applying.close();
});

test("applies the base data even when the seed configuration defaults noBase to true", async () => {
  const { applying, call, post, tokenOf, runApply } = applyingHandler(
    { profile: "dev" },
    { noBase: true },
  );
  expect(await (await call("/apply")).json()).toMatchObject({ canApply: true, noBase: true });
  await post({ dataset: "base", profile: "dev", token: await tokenOf() });
  expect(runApply.mock.calls[0]![0].args).toContain("--no-base=false");
  await applying.close();
});

test("passes the truncate setting the confirmation showed to the command", async () => {
  const { applying, post, tokenOf, runApply } = applyingHandler(
    { profile: "dev" },
    { truncate: true },
  );
  await post({ dataset: "dataset-sample", profile: "dev", token: await tokenOf("dataset-sample") });
  expect(runApply.mock.calls[0]![0].args).toContain("--truncate=true");
  await applying.close();
});

test("refuses an apply confirmed for another workspace than the profile points to now", async () => {
  const { applying, post, tokenOf, runApply } = applyingHandler({ profile: "dev" });
  const response = await post({
    dataset: "base",
    profile: "dev",
    workspaceId: "ws-other",
    token: await tokenOf(),
  });
  expect(response.status).toBe(409);
  expect(runApply).not.toHaveBeenCalled();
  await applying.close();
});

test("reports a failed apply with what the command printed", async () => {
  const runApply = vi
    .fn()
    .mockResolvedValue({ exitCode: 1, output: "Seed failed: row 2 is invalid" });
  const { applying, post, tokenOf } = applyingHandler({ profile: "dev" }, { runApply });
  const token = await tokenOf();
  const response = await post({ dataset: "base", profile: "dev", token });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    success: false,
    exitCode: 1,
    output: "Seed failed: row 2 is invalid",
  });
  await applying.close();
});

test("refuses an apply that does not match the selection, the token or the profile's permission", async () => {
  const { applying, post, tokenOf, runApply } = applyingHandler({ profile: "dev" });
  const token = await tokenOf();
  expect((await post({ dataset: "base", profile: "viewer", token })).status).toBe(409);
  expect((await post({ dataset: "base", profile: "dev", token: "wrong" })).status).toBe(401);
  expect((await post({ dataset: "dataset-missing", profile: "dev", token })).status).toBe(404);
  const readOnly = applyingHandler({ profile: "viewer" });
  const readOnlyToken = await readOnly.tokenOf();
  expect(
    (await readOnly.post({ dataset: "base", profile: "viewer", token: readOnlyToken })).status,
  ).toBe(403);
  const none = applyingHandler({});
  const noneToken = await none.tokenOf();
  expect((await none.post({ dataset: "base", profile: "dev", token: noneToken })).status).toBe(400);
  expect(runApply).not.toHaveBeenCalled();
  expect(readOnly.runApply).not.toHaveBeenCalled();
  expect(none.runApply).not.toHaveBeenCalled();
  await applying.close();
  await readOnly.applying.close();
  await none.applying.close();
});

test("does not start a second apply while one is running", async () => {
  let finish = () => {};
  const runApply = vi.fn<RunApply>().mockImplementation(
    () =>
      new Promise<SeedApplyProcessResult>((resolve) => {
        finish = () => resolve({ exitCode: 0, output: "" });
      }),
  );
  const { applying, post, tokenOf } = applyingHandler({ profile: "dev" }, { runApply });
  const token = await tokenOf();
  const first = post({ dataset: "base", profile: "dev", token });
  await vi.waitFor(() => expect(runApply).toHaveBeenCalledTimes(1));
  expect((await post({ dataset: "base", profile: "dev", token })).status).toBe(409);
  finish();
  expect((await first).status).toBe(200);
  await applying.close();
});

function pendingApply() {
  let signal: AbortSignal | undefined;
  let finish = () => {};
  const runApply = vi.fn<RunApply>().mockImplementation((input) => {
    signal = input.signal;
    return new Promise<SeedApplyProcessResult>((resolve) => {
      finish = () => resolve({ exitCode: 0, output: "" });
      input.signal?.addEventListener("abort", () => resolve({ exitCode: null, output: "" }));
    });
  });
  return { runApply, signal: () => signal, finish: () => finish() };
}

test("stops a running apply on close when the user chooses to stop it", async () => {
  const running = pendingApply();
  const confirmStop = vi.fn().mockResolvedValue(true);
  const { applying, post, tokenOf } = applyingHandler(
    { profile: "dev" },
    { runApply: running.runApply, confirmStop },
  );
  const request = post({ dataset: "base", profile: "dev", token: await tokenOf() });
  await vi.waitFor(() => expect(running.runApply).toHaveBeenCalledTimes(1));
  await applying.close();
  expect(confirmStop).toHaveBeenCalledOnce();
  expect(running.signal()?.aborted).toBe(true);
  await request;
});

test("does not start the apply when the user stops it while the validation is still running", async () => {
  let finishValidation = () => {};
  const runValidate = vi.fn<RunApply>().mockImplementation(
    () =>
      new Promise<SeedApplyProcessResult>((resolve) => {
        finishValidation = () => resolve({ exitCode: 0, output: "valid" });
      }),
  );
  const runApply = vi.fn<RunApply>().mockResolvedValue({ exitCode: 0, output: "" });
  const { applying, post, tokenOf } = applyingHandler(
    { profile: "dev" },
    { runApply, runValidate, confirmStop: async () => true },
  );
  const request = post({ dataset: "base", profile: "dev", token: await tokenOf() });
  await vi.waitFor(() => expect(runValidate).toHaveBeenCalledTimes(1));
  const closing = applying.close();
  await vi.waitFor(() => expect(runValidate.mock.calls[0]?.[0].signal?.aborted).toBe(true));
  finishValidation();
  await closing;
  await request;
  expect(runApply).not.toHaveBeenCalled();
});

test("waits for a running apply to finish on close when the user chooses to wait", async () => {
  const running = pendingApply();
  const confirmStop = vi.fn().mockResolvedValue(false);
  const { applying, post, tokenOf } = applyingHandler(
    { profile: "dev" },
    { runApply: running.runApply, confirmStop },
  );
  const request = post({ dataset: "base", profile: "dev", token: await tokenOf() });
  await vi.waitFor(() => expect(running.runApply).toHaveBeenCalledTimes(1));
  let closed = false;
  const closing = applying.close().then(() => (closed = true));
  await vi.waitFor(() => expect(confirmStop).toHaveBeenCalledOnce());
  expect(closed).toBe(false);
  expect(running.signal()?.aborted).toBe(false);
  running.finish();
  await closing;
  expect(closed).toBe(true);
  await request;
});

test("does not ask anything on close when no apply is running", async () => {
  const confirmStop = vi.fn();
  const { applying } = applyingHandler({ profile: "dev" }, { confirmStop });
  await applying.close();
  expect(confirmStop).not.toHaveBeenCalled();
});

test("passes the base-data scope the confirmation showed when a dataset is applied", async () => {
  const { applying, post, tokenOf, runApply } = applyingHandler(
    { profile: "dev" },
    { noBase: true },
  );
  await post({ dataset: "dataset-sample", profile: "dev", token: await tokenOf("dataset-sample") });
  expect(runApply.mock.calls[0]![0].args).toContain("--no-base=true");
  await applying.close();
});

test("does not start an apply whose check was still running when Studio started closing", async () => {
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => (release = resolve));
  const { applying, post, tokenOf, runApply } = applyingHandler(
    { profile: "dev" },
    {
      listProfiles: async () => {
        await gate;
        return profiles;
      },
    },
  );
  const token = await tokenOf();
  const request = post({ dataset: "base", profile: "dev", token });
  await applying.close();
  release();
  expect((await request).status).toBe(503);
  expect(runApply).not.toHaveBeenCalled();
});

test("closes normally when the apply finishes while the stop question is open", async () => {
  const running = pendingApply();
  let answer: (stop: boolean) => void = () => {};
  const confirmStop = vi.fn(() => new Promise<boolean>((resolve) => (answer = resolve)));
  const { applying, post, tokenOf } = applyingHandler(
    { profile: "dev" },
    { runApply: running.runApply, confirmStop },
  );
  const request = post({ dataset: "base", profile: "dev", token: await tokenOf() });
  await vi.waitFor(() => expect(running.runApply).toHaveBeenCalledTimes(1));
  const closing = applying.close();
  await vi.waitFor(() => expect(confirmStop).toHaveBeenCalledOnce());
  running.finish();
  await request;
  answer(false);
  await expect(closing).resolves.toBeUndefined();
});

test("waits for the stopped apply to exit before it finishes closing", async () => {
  let exit: () => void = () => {};
  let aborted = false;
  const runApply = vi.fn<RunApply>().mockImplementation(
    (input) =>
      new Promise<SeedApplyProcessResult>((resolve) => {
        input.signal?.addEventListener("abort", () => {
          aborted = true;
          exit = () => resolve({ exitCode: null, output: "" });
        });
      }),
  );
  const { applying, post, tokenOf } = applyingHandler(
    { profile: "dev" },
    { runApply, confirmStop: async () => true },
  );
  const request = post({ dataset: "base", profile: "dev", token: await tokenOf() });
  await vi.waitFor(() => expect(runApply).toHaveBeenCalledTimes(1));
  let closed = false;
  const closing = applying.close().then(() => (closed = true));
  await vi.waitFor(() => expect(aborted).toBe(true));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(closed).toBe(false);
  exit();
  await closing;
  await request;
});

test("validates the same data before applying it and applies only when it is valid", async () => {
  const { applying, post, tokenOf, runApply, runValidate } = applyingHandler({ profile: "dev" });
  await post({ dataset: "dataset-sample", profile: "dev", token: await tokenOf("dataset-sample") });
  expect(runValidate).toHaveBeenCalledWith(
    expect.objectContaining({ args: ["validate", "--dataset=sample", "--no-base=false"] }),
  );
  expect(runValidate.mock.invocationCallOrder[0]!).toBeLessThan(
    runApply.mock.invocationCallOrder[0]!,
  );
  await applying.close();
});

test("does not start the apply when the data fails validation and shows what it reported", async () => {
  const runValidate = vi
    .fn<RunApply>()
    .mockResolvedValue({ exitCode: 1, output: "Item.jsonl:2 name must be a string" });
  const { applying, post, tokenOf, runApply } = applyingHandler(
    { profile: "dev" },
    { runValidate },
  );
  const response = await post({ dataset: "base", profile: "dev", token: await tokenOf() });
  expect(await response.json()).toEqual({
    success: false,
    stage: "validate",
    exitCode: 1,
    output: "Item.jsonl:2 name must be a string",
  });
  expect(runApply).not.toHaveBeenCalled();
  await applying.close();
});

test("applies the directories a combination expanded to when it was confirmed, not its name", async () => {
  const { applying, post, tokenOf, runApply, runValidate } = applyingHandler({ profile: "dev" });
  await post({
    dataset: "dataset-combined",
    profile: "dev",
    token: await tokenOf("dataset-combined"),
  });
  expect(runApply.mock.calls[0]![0].args).toContain("--dataset=sample");
  expect(runApply.mock.calls[0]![0].args).not.toContain("--dataset=combined");
  expect(runValidate.mock.calls[0]![0].args).toContain("--dataset=sample");
  await applying.close();
});
