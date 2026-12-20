import { runCommand } from "@politty/zod";
import { describe, expect, test } from "vitest";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { deleteCommand } from "./delete";

describe("profile delete", () => {
  test("prints the deleted profile under JSON output", async () => {
    platformLoginForTest({ profiles: { dev: { workspaceId: testWorkspaceId } } });
    using _json = jsonMode();
    using _logger = silenceLogger("success");
    using stdout = captureStdout();

    const result = await runCommand(deleteCommand, ["dev"]);

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual({ changed: true, name: "dev" });
  });

  test.each(["constructor", "toString", "hasOwnProperty", "__proto__"])(
    "reports that the profile %s, a name every object inherits, is not found",
    async (name) => {
      platformLoginForTest({ profiles: { dev: { workspaceId: testWorkspaceId } } });

      const result = await runCommand(deleteCommand, [name]);

      expect(result).toMatchObject({ success: false, error: { code: "PROFILE_NOT_FOUND" } });
    },
  );
});
