import { runCommand } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { createCommand } from "./create";

vi.mock("#/cli/args/readonly-guard", () => ({
  assertWritable: vi.fn(),
}));

describe("secret vault create", () => {
  test.each([
    ["positionally", ["api-keys"]],
    ["by option name", ["--name", "api-keys"]],
  ])("prints the created vault under JSON output when named %s", async (_, argv) => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    const deps = fakeCliDeps({ client: mockOperatorClient({ createSecretManagerVault: {} }) });
    using _json = jsonMode();
    using _logger = silenceLogger("success");
    using stdout = captureStdout();

    const result = await runCommand(createCommand, argv, { deps });

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({
      changed: true,
      workspaceId: testWorkspaceId,
      name: "api-keys",
    });
  });
});
