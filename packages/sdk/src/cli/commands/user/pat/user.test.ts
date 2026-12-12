import { expect, test } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import {
  platformLoginForTest,
  testProfileToken,
  testWorkspaceId,
} from "#/cli/test-helpers/platform-login";
import { createPatOperatorClient } from "./user";

test("initializes the client with the token loaded for the requested profile", async () => {
  platformLoginForTest({ profiles: { staging: { workspaceId: testWorkspaceId } } });
  const deps = fakeCliDeps({ client: mockOperatorClient({}) });

  await createPatOperatorClient(deps, "staging");

  expect(deps.initOperatorClient).toHaveBeenCalledWith(testProfileToken("staging"));
});
