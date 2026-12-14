import { runCommand } from "@politty/zod";
import { aroundEach, describe, expect, test, vi } from "vitest";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { webhookCommand } from "./webhook";
import { executorCommand } from ".";

describe("executor list --json", () => {
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    deps = fakeCliDeps({
      client: mockOperatorClient({
        listExecutorExecutors: { executors: [], nextPageToken: "" },
        listExecutorIncomingWebhooks: { webhooks: [], nextPageToken: "" },
      }),
    });
    await runTest();
  });

  test.each([
    ["executor list", executorCommand],
    ["webhook list", webhookCommand],
  ])(
    "%s honors logger jsonMode when parent command delegates without json args",
    async (_desc, command) => {
      using stdout = captureStdout();
      using _stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      using _json = jsonMode();

      await runCommand(command, [], { deps });

      expect(stdout.output).not.toBe("");
      expect(JSON.parse(stdout.output)).toEqual([]);
    },
  );
});
