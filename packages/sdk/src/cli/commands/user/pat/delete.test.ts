import { runCommand } from "@politty/zod";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { assertWritable } from "#/cli/args/readonly-guard";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { deleteCommand } from "./delete";
import { createPatOperatorClient } from "./user";

vi.mock("#/cli/args/readonly-guard", () => ({ assertWritable: vi.fn() }));
vi.mock("./user", () => ({ createPatOperatorClient: vi.fn() }));

describe("user pat delete", () => {
  let deps: FakeCliDeps;

  beforeEach(() => {
    deps = fakeCliDeps();
    vi.mocked(assertWritable).mockResolvedValue(undefined);
    vi.mocked(createPatOperatorClient).mockResolvedValue(
      mockOperatorClient({ deletePersonalAccessToken: {} }),
    );
  });

  test("applies an explicit profile to the readonly guard and operator client", async () => {
    const result = await runCommand(deleteCommand, ["token-name", "--profile", "readonly"], {
      deps,
    });

    expect(result.success).toBe(true);
    expect(assertWritable).toHaveBeenCalledWith({ profile: "readonly" });
    expect(createPatOperatorClient).toHaveBeenCalledWith(deps, "readonly");
  });

  test("prints the deleted token's name under JSON output", async () => {
    using _json = jsonMode();
    using stdout = captureStdout();

    await runCommand(deleteCommand, ["token-name"], { deps });

    expect(JSON.parse(stdout.output)).toEqual({ changed: true, name: "token-name" });
  });
});
