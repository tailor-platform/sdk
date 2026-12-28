import { expect, test } from "vitest";
import { t } from "../../configure/types/type";
import { serializeDateFields } from "../../runtime/date";
import { Temporal } from "../../runtime/temporal";
import { mockTailordb, mockWorkflow } from "../mock";
import { generateId } from "./fixtures/uses-web-crypto";
import type { AddressInfo } from "node:net";

test("web crypto API works in tailor-runtime", () => {
  const id = generateId();
  expect(id).toMatch(/^[0-9a-f-]{36}$/);
});

test("node:crypto is allowed in test files directly", async () => {
  const { randomUUID } = await import("node:crypto");
  expect(randomUUID()).toMatch(/^[0-9a-f-]{36}$/);
});

test("type-only imports from blocked modules are not blocked", async () => {
  const { fakeHash } = await import("./fixtures/uses-node-crypto-types");
  expect(fakeHash("hello")).toBe(5);
});

test("base platform globals are injected; namespace mocks install on acquire", () => {
  using _db = mockTailordb();
  using _wf = mockWorkflow();
  const g = globalThis;
  // Base surface (always present under the tailor-runtime environment).
  expect(g.tailor).toBeDefined();
  expect(g.tailordb).toBeDefined();
  expect(g.tailor.context.getInvoker).toBeTypeOf("function");
  expect(TailorErrors).toBeTypeOf("function");
  expect(TailorDBFileError).toBeTypeOf("function");
  // Namespace mocks are installed once the corresponding mock is acquired.
  expect(g.tailordb.Client).toBeTypeOf("function");
  expect(g.tailor.workflow.execJobFunction).toBeTypeOf("function");
});

test("__tailorRuntimeActive flag is set when the environment is active", () => {
  expect("__tailorRuntimeActive" in globalThis).toBe(true);
});

test("Web Standard / ECMAScript globals remain available after whitelist cleanup", () => {
  // The environment hides everything not on ALLOWED_GLOBALS. These are
  // intentionally on the whitelist (sourced from `globals.builtin` and
  // `globals.shared-node-browser`), so they must survive.
  expect(typeof console).toBe("object");
  expect(typeof fetch).toBe("function");
  expect(typeof URL).toBe("function");
  expect(typeof URLSearchParams).toBe("function");
  expect(typeof Math).toBe("object");
  expect(typeof setTimeout).toBe("function");
  expect(typeof Promise).toBe("function");
});

test("fetch, Response, and Request carry bodies", async () => {
  expect(await Response.json({ ok: true }).json()).toEqual({ ok: true });
  expect(await new Request("http://localhost/", { method: "POST", body: "a" }).text()).toBe("a");

  const { createServer } = await import("node:http");
  const server = createServer((request, response) => request.pipe(response));
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  try {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}/`, { method: "POST", body: "b" });
    expect(await response.text()).toBe("b");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("a value assigned to a hidden global is visible to user code but not to Node", async () => {
  const g = globalThis as Record<string, unknown>;
  g.Buffer = Uint8Array;
  expect(Buffer).toBe(Uint8Array);
  expect(await new Response("a").text()).toBe("a");
  g.Buffer = undefined;
  expect(typeof Buffer).toBe("undefined");
});

test("Temporal is available in the platform environment without Node flags", () => {
  expect(typeof Temporal).toBe("object");
  expect(Temporal.PlainDate.from("2026-09-15").toString()).toBe("2026-09-15");
  expect(Temporal.Instant.from("2026-09-15T00:00:00+09:00").toString()).toBe(
    "2026-09-14T15:00:00Z",
  );
  expect(Temporal.PlainTime.from("12:30").toString({ smallestUnit: "minute" })).toBe("12:30");
});

test("Temporal fields parse and serialize through the environment implementation", () => {
  const fields = t.object({
    day: t.date({ as: "temporal" }),
    at: t.datetime({ as: "temporal" }),
    time: t.time({ as: "temporal" }),
  });
  const input = { day: "2026-09-16", at: "2026-09-16T00:00:00Z", time: "23:59" };
  const result = fields.parse({ value: input, data: input, invoker: null });
  if (result.issues) throw new Error(JSON.stringify(result.issues));
  expect(result.value.day).toBeInstanceOf(Temporal.PlainDate);
  expect(result.value.at).toBeInstanceOf(Temporal.Instant);
  expect(result.value.time).toBeInstanceOf(Temporal.PlainTime);
  result.value.time = result.value.time.with({ second: 59, millisecond: 999 });
  expect(serializeDateFields(fields, result.value)).toEqual(input);
  expect(
    t.date({ as: "temporal" }).parse({ value: "2026-02-30", data: {}, invoker: null }),
  ).toHaveProperty("issues");
  expect(() =>
    serializeDateFields(t.date({ as: "temporal" }), Temporal.PlainDate.from("+010000-01-01")),
  ).toThrow("4-digit year");
});
