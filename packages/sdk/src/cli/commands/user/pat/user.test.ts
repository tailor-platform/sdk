import { expect, test, vi } from "vitest";
import { initOperatorClient } from "#/cli/platform/client";
import { loadAccessToken } from "#/cli/platform/context";
import { createPatOperatorClient } from "./user";

vi.mock("#/cli/platform/client", () => ({
  initOperatorClient: vi.fn(),
}));

vi.mock("#/cli/platform/context", () => ({
  loadAccessToken: vi.fn(),
}));

test("initializes the client with the token loaded for the requested profile", async () => {
  vi.mocked(loadAccessToken).mockResolvedValue("scoped-token");

  await createPatOperatorClient("missing-profile");

  expect(loadAccessToken).toHaveBeenCalledWith({ profile: "missing-profile" });
  expect(initOperatorClient).toHaveBeenCalledWith("scoped-token");
});
