import { describe, expect, test } from "vitest";
import { lintWithLocalRule } from "./test-helpers/local-rule";

const flagged = [
  "signal.throwIfAborted(); await send(await prepare());",
  'export async function f1() { signal.throwIfAborted(); await fetch(url, { headers: { "User-Agent": await userAgent() } }); }',
  "export async function f2() { signal?.throwIfAborted(); await send(await prepare()); }",
  'export async function f3() { signal["throwIfAborted"](); await send(await prepare()); }',
  "export async function f4() { signal.throwIfAborted(); return await send(await prepare()); }",
  "export async function f5() { signal.throwIfAborted(); const _sent = await send(await prepare()); return _sent; }",
  "export async function f6() { signal.throwIfAborted(); return new Request(url, { body: await body() }); }",
  "export async function f7() { signal.throwIfAborted(); await send(wrap(await prepare())); }",
  "export async function f8() { signal.throwIfAborted(); await (await getClient()).deleteX(request); }",
  "export async function f9() { signal.throwIfAborted(); await sendTagged`ua=${await userAgent()}`; }",
  "export async function f10() { signal.throwIfAborted(); results.push(await client.deleteX(request)); }",
  'export async function f11(kind: string) { switch (kind) { case "a": signal.throwIfAborted(); await send(await prepare()); } }',
  "export async function f12() { signal.throwIfAborted(); try { await send(await prepare()); } finally { done(); } }",
  "export async function f13() { signal.throwIfAborted(); if (ready) { signal.throwIfAborted(); await send(await prepare()); } }",
];

const clean = [
  "export async function c1() { signal.throwIfAborted(); const _ua = await userAgent(); await send(_ua); }",
  "export async function c2() { signal.throwIfAborted(); await send(value); }",
  "export async function c3() { await send(await prepare()); }",
  "export async function c4() { signal.throwIfAborted(); log(); await send(await prepare()); }",
  "export async function c5() { signal.throwIfAborted(); await send(async () => await prepare()); }",
  "export async function c6() { signal.throwIfAborted(); await send(async function () { await prepare(); }); }",
  "export async function c7() { signal.throwIfAborted(reason); await send(await prepare()); }",
  "export async function c8() { signal.throwIfAbortedLater(); await send(await prepare()); }",
  "export async function c9() { if (ready) signal.throwIfAborted(); await send(await prepare()); }",
  "export async function c10() { await send(await prepare()); signal.throwIfAborted(); }",
  "export async function c12() { signal.throwIfAborted(); async function inner() { await send(await prepare()); } return inner; }",
  "export async function c11() { signal.throwIfAborted(); const _deleted = await client.deleteX(request); results.push(_deleted); }",
  "declare const signal: AbortSignal & { throwIfAbortedLater(): void };",
  "declare const url: string;",
  "declare const value: unknown;",
  "declare const request: unknown;",
  "declare const reason: unknown;",
  "declare const ready: boolean;",
  "declare const results: unknown[];",
  "declare const client: { deleteX(request: unknown): Promise<unknown> };",
  "declare function send(...args: unknown[]): Promise<unknown>;",
  "declare function prepare(): Promise<unknown>;",
  "declare function userAgent(): Promise<string>;",
  "declare function body(): Promise<string>;",
  "declare function wrap(value: unknown): unknown;",
  "declare function getClient(): Promise<typeof client>;",
  "declare function sendTagged(strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown>;",
  "declare function log(): void;",
  "declare function done(): void;",
];

const fixture = [...flagged, ...clean, ""].join("\n");

function lint(level: "error" | "off") {
  return lintWithLocalRule({
    rule: "no-await-in-abort-guarded-call",
    level,
    fileName: "src/cli/commands/command.ts",
    source: fixture,
  });
}

describe("local/no-await-in-abort-guarded-call", () => {
  test("flags an await nested in a call of the statement right after throwIfAborted()", () => {
    expect(lint("error")).toEqual(
      flagged.map((_, index) => ({
        rule: "local(no-await-in-abort-guarded-call)",
        line: index + 1,
      })),
    );
  });

  test("reports nothing when disabled, so the fixture itself is clean", () => {
    expect(lint("off")).toEqual([]);
  });
});
