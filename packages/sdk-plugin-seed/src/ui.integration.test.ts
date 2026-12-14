import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { expect, test, vi } from "vitest";
import { createSeedUiHandler } from "./ui";

const { loadSeedContext } = vi.hoisted(() => ({ loadSeedContext: vi.fn() }));
vi.mock("@tailor-platform/sdk/cli", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tailor-platform/sdk/cli")>()),
  loadSeedContext,
}));

test("authenticates the mounted API, saves to the dataset source and closes event streams", async () => {
  const distPath = tempDirForTest("seed-ui-integration-");
  mkdirSync(`${distPath}/data/demo`, { recursive: true });
  const base = '{"id":1,"name":"Base"}\n';
  writeFileSync(`${distPath}/data/Item.jsonl`, base);
  writeFileSync(`${distPath}/data/demo/Item.jsonl`, '{"id":2,"name":"Demo"}\n');
  loadSeedContext.mockResolvedValue({
    distPath,
    datasets: {},
    namespaces: [{ namespace: "test", types: ["Item"] }],
    idpUser: null,
  });
  const handler = createSeedUiHandler({
    clientDir: distPath,
    loadContext: () => loadSeedContext(),
  });
  const origin = "http://localhost";
  const serve = (request: Request) => handler(request, { basePath: "/" });
  try {
    const session = await (
      await serve(new Request(`${origin}/session?dataset=dataset-demo`))
    ).json();
    const root = new URL(session.baseUrl, origin).href;
    const api = (name: string, init?: RequestInit) =>
      serve(
        new Request(`${root}${name}`, {
          ...init,
          headers: {
            authorization: `Bearer ${session.token}`,
            "content-type": "application/json",
            origin,
          },
        }),
      );
    expect((await serve(new Request(`${root}api/tables`))).status).toBe(401);
    const tables = await (await api("api/tables")).json();
    expect(tables.tables).toEqual([expect.objectContaining({ name: "Item", rowCount: 2 })]);
    const write = await api("api/tables/Item/rows/2", {
      method: "PATCH",
      body: JSON.stringify({ changes: { name: "Edited" } }),
    });
    expect(write.status).toBe(200);
    expect(readFileSync(`${distPath}/data/Item.jsonl`, "utf8")).toBe(base);
    expect(JSON.parse(readFileSync(`${distPath}/data/demo/Item.jsonl`, "utf8"))).toMatchObject({
      id: 2,
      name: "Edited",
    });
    const events = await api("api/events");
    const reader = events.body!.getReader();
    await reader.read();
    await handler.close();
    let next = await reader.read();
    while (!next.done) next = await reader.read();
    expect(next.done).toBe(true);
    expect((await serve(new Request(`${origin}/session`))).status).toBe(503);
  } finally {
    await handler.close();
  }
});
