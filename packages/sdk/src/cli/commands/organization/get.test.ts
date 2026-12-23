import { Code, ConnectError } from "@connectrpc/connect";
import { runCommand } from "@politty/zod";
import { expect, test } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { getCommand } from "./get";

const organizationId = "11111111-1111-4111-8111-111111111111";

test("fails with the documented code when the Platform does not find the organization", async () => {
  platformLoginForTest();
  const client = mockOperatorClient({
    getOrganization: () =>
      Promise.reject(new ConnectError("organization not found", Code.NotFound)),
  });

  const result = await runCommand(getCommand, ["--organization-id", organizationId], {
    deps: fakeCliDeps({ client }),
  });

  expect(result.error).toMatchObject({
    code: "ORGANIZATION_NOT_FOUND",
    message: `Organization "${organizationId}" not found.`,
    context: { organizationId },
  });
});
