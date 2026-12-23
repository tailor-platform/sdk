import { runCommand } from "@politty/zod";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient, type OperatorClientMock } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { updateCommand } from "./update";
import { createPatOperatorClient } from "./user";

vi.mock("./user", () => ({ createPatOperatorClient: vi.fn() }));

describe("user pat update", () => {
  let deps: FakeCliDeps;
  let client: OperatorClientMock<"deletePersonalAccessToken" | "createPersonalAccessToken">;

  beforeEach(() => {
    platformLoginForTest({
      profiles: {
        dev: { workspaceId: testWorkspaceId },
        readonly: { workspaceId: testWorkspaceId, readonly: true },
      },
    });
    deps = fakeCliDeps();
    client = mockOperatorClient({
      deletePersonalAccessToken: {},
      createPersonalAccessToken: { accessToken: "token" },
    });
    vi.mocked(createPatOperatorClient).mockResolvedValue(client);
  });

  test("applies an explicit profile to the operator client", async () => {
    const result = await runCommand(updateCommand, ["token-name", "--profile", "dev"], {
      deps,
    });

    expect(result.success).toBe(true);
    expect(createPatOperatorClient).toHaveBeenCalledWith(deps, "dev");
  });

  test("refuses an explicit read-only profile before replacing the token", async () => {
    const result = await runCommand(updateCommand, ["token-name", "--profile", "readonly"], {
      deps,
    });

    expect(result.error).toMatchObject({ code: "PROFILE_READONLY" });
    expect(client.deletePersonalAccessToken).not.toHaveBeenCalled();
  });
});
