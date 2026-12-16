import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { createStudioClient } from "@lines-db/studio/client";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { createSeedUiHandler } from "./ui";
import type { SeedSession } from "./ui";
import type { SeedContext } from "@tailor-platform/sdk/cli";

let root: string;
let data: string;
let handler: ReturnType<typeof createSeedUiHandler>;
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
  const context = {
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
