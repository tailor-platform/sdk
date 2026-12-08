import { expect, test } from "vitest";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { createPatOperatorClient } from "./user";

test("initializes the client with the token loaded for the requested profile", async () => {
  const deps = fakeCliDeps({ client: mockOperatorClient({}), accessToken: "scoped-token" });

  await createPatOperatorClient(deps, "missing-profile");

  expect(deps.loadAccessToken).toHaveBeenCalledWith({ profile: "missing-profile" });
  expect(deps.initOperatorClient).toHaveBeenCalledWith("scoped-token");
});
