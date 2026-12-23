import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { expect, test } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { getCommand } from "./get";

const organizationId = "11111111-1111-4111-8111-111111111111";
const folderId = "22222222-2222-4222-8222-222222222222";

test("fails with the documented code when the Platform does not find the folder", async () => {
  platformLoginForTest();
  const client = mockOperatorClient({
    getOrganizationFolder: () =>
      Promise.reject(new ConnectError("folder not found", Code.NotFound)),
  });

  const result = await runCommand(
    getCommand,
    ["--organization-id", organizationId, "--folder-id", folderId],
    {
      deps: fakeCliDeps({ client }),
    },
  );

  expect(result.error).toMatchObject({
    code: "FOLDER_NOT_FOUND",
    message: `Folder "${folderId}" not found.`,
    context: { organizationId, folderId },
  });
});
