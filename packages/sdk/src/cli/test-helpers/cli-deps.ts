import { vi, type Mock } from "vitest";
import { internalError } from "#/cli/errors/errors";
import type { OperatorClient } from "#/cli/platform/client";
import type { CliDeps } from "#/cli/platform/deps";

/** What {@link fakeCliDeps} hands out; a member asked for a value left out fails the test. */
export type FakeCliDepsValues = {
  client?: OperatorClient | undefined;
  workspaceId?: string | undefined;
  accessToken?: string | undefined;
};

/** CLI deps whose members are `vi.fn` spies, as {@link fakeCliDeps} returns them. */
export type FakeCliDeps = { [K in keyof CliDeps]: Mock<CliDeps[K]> };

/**
 * Build CLI deps for a test, to pass as `runCommand(command, argv, { deps })` or to a function
 * that takes deps. Each member is a spy, so a test can assert the profile or workspace a command
 * asked for.
 * @param values - The client, workspace ID, and access token the members return
 * @returns Deps whose members return those values
 */
export function fakeCliDeps(values: FakeCliDepsValues = {}): FakeCliDeps {
  return {
    loadAccessToken: vi.fn<CliDeps["loadAccessToken"]>(async () => values.accessToken ?? "token"),
    initOperatorClient: vi.fn<CliDeps["initOperatorClient"]>(async () => {
      if (!values.client) throw internalError("fakeCliDeps: the test gave no client");
      return values.client;
    }),
    loadWorkspaceId: vi.fn<CliDeps["loadWorkspaceId"]>(async () => {
      if (values.workspaceId === undefined) {
        throw internalError("fakeCliDeps: the test gave no workspace ID");
      }
      return values.workspaceId;
    }),
  };
}
