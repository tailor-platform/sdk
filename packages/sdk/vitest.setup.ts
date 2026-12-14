import { makeTempDir, removeTempDir } from "@tailor-platform/shared/test-helpers/temp-dir";
import { afterAll, aroundEach, vi } from "vitest";
import { fakeKeyringPasswords } from "./src/cli/test-helpers/fake-keyring";

// SDK unit tests use the Node environment; consumer tests receive Temporal
// from tailor-runtime instead.
if (!("Temporal" in globalThis)) {
  Object.defineProperty(globalThis, "Temporal", {
    value: (await import("temporal-polyfill/full/implementation")).Temporal,
    configurable: true,
    writable: true,
  });
}

// Tests must not observe variables exported by the developer's shell that
// change CLI behavior: TAILOR_* (profile, machine user, token, ...),
// FORCE_COLOR (styles output to non-TTY streams), and EDITOR/VISUAL (select the
// editor a command spawns, which would block the run). Tests that need one set
// it explicitly. The e2e project does not load this file: it takes workspace
// credentials from the environment by design.
export const STRIPPED_ENV_KEYS: readonly string[] = ["FORCE_COLOR", "EDITOR", "VISUAL"];

export function stripDeveloperEnv(env: NodeJS.ProcessEnv): void {
  for (const key of Object.keys(env)) {
    if (key.startsWith("TAILOR_")) {
      delete env[key];
    }
  }
  for (const key of STRIPPED_ENV_KEYS) {
    delete env[key];
  }
}

stripDeveloperEnv(process.env);

// Tests must not read or write the developer's stored logins: the CLI's
// per-user files go to a directory of this test file, or of the test through
// `tempPlatformConfigDirForTest`, and the OS keyring is an in-memory fake.
const xdgConfigHome = makeTempDir("tailor-sdk-xdg-");
process.env.XDG_CONFIG_HOME = xdgConfigHome;
afterAll(() => {
  removeTempDir(xdgConfigHome);
});

vi.mock("@napi-rs/keyring", () => import("./src/cli/test-helpers/fake-keyring"));

// Cleared before the test's own `aroundEach`, which may seed tokens.
aroundEach(async (runTest) => {
  fakeKeyringPasswords.clear();
  await runTest();
});
