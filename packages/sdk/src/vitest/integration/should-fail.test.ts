import { expect, test } from "vitest";

test("importing production code that uses node:crypto should throw", async () => {
  await expect(import("./fixtures/uses-node-crypto")).rejects.toThrow(
    "not available in the Tailor Platform runtime",
  );
});

test("Node.js globals stay undefined while Node reads them for a Response", async () => {
  const { prepareStackTrace } = Error;
  Error.stackTraceLimit = 0;
  const seen: string[] = [];
  const body = new ReadableStream({
    pull(controller) {
      seen.push(typeof Buffer, typeof global, typeof setImmediate, typeof clearImmediate);
      controller.close();
    },
  });
  await new Response(body).text();
  expect(seen).toEqual(["undefined", "undefined", "undefined", "undefined"]);
  expect(Error.prepareStackTrace).toBe(prepareStackTrace);
  expect(Error.stackTraceLimit).toBe(0);
});
