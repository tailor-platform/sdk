import { vi, type Mock } from "vitest";
import { internalError } from "#/cli/errors/errors";
import type { OperatorClient } from "#/cli/platform/client";
import type { CliDeps } from "#/cli/platform/deps";

/** What {@link fakeCliDeps} hands out; a client asked for when none was given fails the test. */
export type FakeCliDepsValues = {
  client?: OperatorClient | undefined;
};

/** CLI deps whose members are `vi.fn` spies, as {@link fakeCliDeps} returns them. */
export type FakeCliDeps = { [K in keyof CliDeps]: Mock<CliDeps[K]> };

/**
 * Build CLI deps for a test, to pass as `runCommand(command, argv, { deps })` or to a function
 * that takes deps. `initOperatorClient` is a spy, so a test can assert the token and platform
 * settings a command connects with. Seed the login those come from with `platformLoginForTest()`.
 * @param values - The client `initOperatorClient` returns
 * @returns Deps whose members return those values
 */
export function fakeCliDeps(values: FakeCliDepsValues = {}): FakeCliDeps {
  return {
    initOperatorClient: vi.fn<CliDeps["initOperatorClient"]>(async () => {
      if (!values.client) throw internalError("fakeCliDeps: the test gave no client");
      return values.client;
    }),
  };
}
