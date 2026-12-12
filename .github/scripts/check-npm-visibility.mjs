#!/usr/bin/env node
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";

const SPEC =
  /^((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;

const { values } = parseArgs({
  options: {
    timeout: { type: "string", default: "900" },
    interval: { type: "string", default: "30" },
  },
});

function toMilliseconds(seconds) {
  const milliseconds = Math.ceil(Number(seconds) * 1000);
  if (!Number.isSafeInteger(milliseconds) || milliseconds < 1 || milliseconds > 2_147_483_647) {
    throw new Error("Timeout and interval must be positive durations");
  }
  return milliseconds;
}

const timeout = toMilliseconds(values.timeout);
const interval = toMilliseconds(values.interval);
const specs = JSON.parse(process.env.NPM_UNCONFIRMED_PACKAGES ?? "[]");
if (!Array.isArray(specs) || specs.some((spec) => typeof spec !== "string" || !SPEC.test(spec))) {
  throw new Error("NPM_UNCONFIRMED_PACKAGES must contain exact package versions");
}

async function isVisible(spec, requestTimeout) {
  const [, name, version] = SPEC.exec(spec);
  try {
    const response = await fetch(
      "https://registry.npmjs.org/" + encodeURIComponent(name) + "/" + encodeURIComponent(version),
      { redirect: "error", signal: AbortSignal.timeout(requestTimeout) },
    );
    if (!response.ok) return false;
    const metadata = await response.json();
    return metadata.name === name && metadata.version === version;
  } catch {
    return false;
  }
}

const deadline = Date.now() + timeout;
let pending = [...new Set(specs)];
while (pending.length > 0 && Date.now() < deadline) {
  const requestTimeout = Math.max(1, Math.min(10_000, deadline - Date.now()));
  const visible = await Promise.all(pending.map((spec) => isVisible(spec, requestTimeout)));
  pending = pending.filter((_, index) => !visible[index]);
  const delay = Math.min(interval, deadline - Date.now());
  if (pending.length === 0 || delay <= 0) break;
  await sleep(delay);
}

console.log(JSON.stringify(pending));
