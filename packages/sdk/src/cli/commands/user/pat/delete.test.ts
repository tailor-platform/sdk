import { runCommand } from "@politty/zod";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient, type OperatorClientMock } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { deleteCommand } from "./delete";
import { createPatOperatorClient } from "./user";

vi.mock("./user", () => ({ createPatOperatorClient: vi.fn() }));

describe("user pat delete", () => {
  let deps: FakeCliDeps;
  let client: OperatorClientMock<"deletePersonalAccessToken">;

  beforeEach(() => {
    platformLoginForTest({
      profiles: {
        dev: { workspaceId: testWorkspaceId },
        readonly: { workspaceId: testWorkspaceId, readonly: true },
      },
    });
    deps = fakeCliDeps();
    client = mockOperatorClient({ deletePersonalAccessToken: {} });
    vi.mocked(createPatOperatorClient).mockResolvedValue(client);
  });

  test("applies an explicit profile to the operator client", async () => {
    const result = await runCommand(deleteCommand, ["token-name", "--profile", "dev"], {
      deps,
    });

    expect(result.success).toBe(true);
    expect(createPatOperatorClient).toHaveBeenCalledWith(deps, "dev");
  });

  test("refuses an explicit read-only profile before deleting the token", async () => {
    const result = await runCommand(deleteCommand, ["token-name", "--profile", "readonly"], {
      deps,
    });

    expect(result.error).toMatchObject({ code: "PROFILE_READONLY" });
    expect(client.deletePersonalAccessToken).not.toHaveBeenCalled();
  });

  test("prints the deleted token's name under JSON output", async () => {
    using _json = jsonMode();
    using stdout = captureStdout();

    await runCommand(deleteCommand, ["token-name"], { deps });

    expect(JSON.parse(stdout.output)).toEqual({ changed: true, name: "token-name" });
  });
});
