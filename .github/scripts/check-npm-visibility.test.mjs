import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./check-npm-visibility.mjs", import.meta.url));
const first = "@tailor-platform/sdk@2.56.0";
const second = "@tailor-platform/sdk-plugin-studio@0.4.1";
const third = "@tailor-platform/sdk-plugin-tailordb-erd@0.8.1";

async function mockFetch() {
  const { appendFileSync } = await import("node:fs");
  const { setTimeout: sleep } = await import("node:timers/promises");
  const responses = JSON.parse(process.env.TEST_RESPONSES);
  const counts = new Map();
  globalThis.fetch = async (url, options) => {
    const { origin, pathname } = new URL(url);
    const [, pkg, rawVersion] = pathname.split("/");
    const [name, version] = [decodeURIComponent(pkg), decodeURIComponent(rawVersion)];
    const spec = name + "@" + version;
    const count = counts.get(spec) ?? 0;
    counts.set(spec, count + 1);
    appendFileSync(
      process.env.TEST_REQUESTS,
      JSON.stringify({ origin, pathname, spec, method: options.method ?? "GET" }) + "\n",
    );
    const actions = responses[spec] ?? [];
    const action = actions[Math.min(count, actions.length - 1)];
    if (action === "network-error") throw new Error("connection failed");
    if (action === "slow") await sleep(2000, undefined, { signal: options.signal });
    if (action === "mismatch") return Response.json({ name, version: "0.0.0" });
    return action === "visible"
      ? Response.json({ name, version })
      : new Response(null, { status: 404 });
  };
}

function run(t, specs, responses, timeout = "0.5") {
  const dir = mkdtempSync(join(tmpdir(), "npm-visibility-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, "requests.jsonl");
  const mock = "await (" + mockFetch.toString() + ")();";
  const result = spawnSync(
    process.execPath,
    [
      "--import",
      "data:text/javascript," + encodeURIComponent(mock),
      script,
      "--timeout",
      timeout,
      "--interval",
      "0.01",
    ],
    {
      encoding: "utf8",
      timeout: 5_000,
      env: {
        ...process.env,
        NPM_UNCONFIRMED_PACKAGES: JSON.stringify(specs),
        TEST_REQUESTS: log,
        TEST_RESPONSES: JSON.stringify(responses),
      },
    },
  );
  let calls = [];
  try {
    calls = readFileSync(log, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return { ...result, calls };
}

test("checks exact versions and stops probing each one once visible", (t) => {
  const result = run(t, [first, second, first], {
    [first]: ["network-error", "visible"],
    [second]: ["visible"],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), []);
  assert.deepEqual(
    result.calls.map((call) => call.spec),
    [first, second, first],
  );
  assert.ok(
    result.calls.every(
      (call) => call.origin === "https://registry.npmjs.org" && call.method === "GET",
    ),
  );
  assert.equal(result.calls[0].pathname, "/%40tailor-platform%2Fsdk/2.56.0");
});

test("a slow version never masks later versions, and wrong version metadata stays unconfirmed", (t) => {
  const result = run(t, [first, second, third], {
    [first]: ["slow"],
    [second]: ["visible"],
    [third]: ["mismatch"],
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [first, third]);
  assert.ok(result.calls.some((call) => call.spec === second));
  assert.equal(result.calls.filter((call) => call.spec === second).length, 1);
});

test("queries nothing when every package was already confirmed", (t) => {
  const result = run(t, [], {});
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), []);
  assert.deepEqual(result.calls, []);
});

test("rejects version ranges and dist-tags before querying", (t) => {
  const result = run(t, [first, "@tailor-platform/sdk@latest"], {});
  assert.equal(result.status, 1);
  assert.match(result.stderr, /must contain exact package versions/);
  assert.deepEqual(result.calls, []);
});
