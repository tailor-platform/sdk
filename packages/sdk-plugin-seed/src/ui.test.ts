import { mkdirSync, writeFileSync } from "node:fs";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { describe, expect, test, vi } from "vitest";
import { createSeedUiHandler } from "./ui";

const { loadSeedContext, createStudioHandler } = vi.hoisted(() => ({
  loadSeedContext: vi.fn(),
  createStudioHandler: vi.fn(),
}));
vi.mock("@tailor-platform/sdk/cli", () => ({ loadSeedContext, arg: (value: unknown) => value }));
vi.mock("@lines-db/studio", () => ({ createStudioHandler }));

function setup() {
  vi.clearAllMocks();
  const distPath = tempDirForTest("seed-ui-");
  mkdirSync(`${distPath}/data/demo`, { recursive: true });
  writeFileSync(`${distPath}/data/Item.jsonl`, '{"id":"base"}\n');
  writeFileSync(`${distPath}/data/demo/Item.jsonl`, '{"id":"demo"}\n');
  loadSeedContext.mockResolvedValue({
    distPath,
    datasets: { sample: ["demo"] },
    namespace: "test",
    namespaces: [{ namespace: "test", types: ["Item"] }],
    idpUser: null,
  });
  const fetch = vi.fn(async (_request: Request) => Response.json({ tables: [] }));
  const close = vi.fn(async () => {});
  createStudioHandler.mockResolvedValue({ token: "test-token", fetch, close });
  const handler = createSeedUiHandler({ clientDir: distPath });
  const request = (path: string, init?: RequestInit) =>
    handler(new Request(`http://localhost${path}`, init));
  return { distPath, request, handler, fetch, close };
}

describe("seed tab", () => {
  test("serves the frame without loading seed config, including HEAD", async () => {
    const { distPath, request } = setup();
    writeFileSync(`${distPath}/index.html`, '<div id="root"></div>');
    const response = await request("/");
    expect(await response.text()).toContain('id="root"');
    expect(await (await request("/", { method: "HEAD" })).text()).toBe("");
  });

  test("opens base data once and lists local datasets and configured combinations", async () => {
    const { distPath, request, handler, fetch: forwardFetch, close } = setup();
    try {
      const first = await (await request("/session")).json();
      expect(first).toEqual({
        token: "test-token",
        baseUrl: "data/0/",
        selected: "",
        datasets: ["demo", "sample"],
      });
      await request("/session");
      expect(createStudioHandler).toHaveBeenCalledTimes(1);
      expect(createStudioHandler).toHaveBeenLastCalledWith({
        dataDir: `${distPath}/data`,
        writeFilledValues: "primaryKey",
        frameAncestors: "self",
      });
      const forwarded = await request("/data/0/api/tables?token=test-token");
      expect(forwarded.status).toBe(200);
      expect(new URL(forwardFetch.mock.calls[0]![0].url).pathname).toBe("/api/tables");
    } finally {
      await handler.close();
    }
    expect(close).toHaveBeenCalledWith();
  });

  test("opens a configured combination on top of base with shared schemas", async () => {
    const { distPath, request, handler } = setup();
    try {
      const response = await request("/session?dataset=sample");
      expect(response.status).toBe(200);
      expect(createStudioHandler).toHaveBeenLastCalledWith({
        dataDir: [`${distPath}/data`, `${distPath}/data/demo`],
        schemaDir: `${distPath}/data`,
        writeFilledValues: "primaryKey",
        frameAncestors: "self",
      });
    } finally {
      await handler.close();
    }
  });

  test("retries failed initialization and keeps different datasets isolated", async () => {
    const { request, handler } = setup();
    createStudioHandler.mockRejectedValueOnce(new Error("invalid schema"));
    try {
      expect((await request("/session")).status).toBe(400);
      const base = await (await request("/session")).json();
      const demo = await (await request("/session?dataset=demo")).json();
      expect(base.baseUrl).not.toBe(demo.baseUrl);
      expect((await request(`/data/0/api/tables`)).status).toBe(404);
    } finally {
      await handler.close();
    }
  });

  test("rejects an unknown dataset before creating a studio", async () => {
    const { request, handler } = setup();
    try {
      const response = await request("/session?dataset=../outside");
      expect(response.status).toBe(400);
    } finally {
      await handler.close();
    }
  });

  test("does not expose static files outside the client or accept writes to session", async () => {
    const { request, handler } = setup();
    expect((await request("/assets/%2e%2e%2f%2e%2e%2fsecret.js")).status).toBe(404);
    expect((await request("/session", { method: "POST" })).status).toBe(405);
    expect((await request("/data/99/api/tables")).status).toBe(404);
    await handler.close();
  });
});
