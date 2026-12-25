import { arg, runCommand } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { fakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { platformLoginForTest } from "#/cli/test-helpers/platform-login";
import { workspaceArgs } from "./args";
import { defineAppCommand, definePublicAppCommand } from "./command";

const optionWorkspace = "11111111-1111-4111-8111-111111111111";
const variableWorkspace = "22222222-2222-4222-8222-222222222222";
const profileWorkspace = "33333333-3333-4333-8333-333333333333";

const readVariable = () => process.env.TAILOR_PLATFORM_WORKSPACE_ID;

function login(variable: string | undefined): void {
  platformLoginForTest({ profiles: { staging: { workspaceId: profileWorkspace } } });
  vi.stubEnv("TAILOR_PLATFORM_WORKSPACE_ID", variable);
}

describe.each([
  { name: "defineAppCommand", define: defineAppCommand },
  { name: "definePublicAppCommand", define: definePublicAppCommand as typeof defineAppCommand },
])("$name", ({ define }) => {
  test.each([
    {
      source: "--workspace-id over the variable",
      argv: ["-w", optionWorkspace],
      variable: variableWorkspace,
      expected: optionWorkspace,
    },
    { source: "the profile", argv: ["-p", "staging"], expected: profileWorkspace },
    {
      source: "the variable over the profile",
      argv: ["-p", "staging"],
      variable: variableWorkspace,
      expected: variableWorkspace,
    },
    { source: "nothing", argv: [], expected: undefined },
    { source: "a profile that does not exist", argv: ["-p", "missing"], expected: undefined },
  ])(
    "runs with TAILOR_PLATFORM_WORKSPACE_ID set to the workspace named by $source, and restores it",
    async ({ argv, variable, expected }) => {
      login(variable);
      const command = define({
        name: "probe",
        args: z.strictObject({ ...workspaceArgs }),
        run: readVariable,
      });

      const result = await runCommand(command, argv, { deps: fakeCliDeps() });

      expect(result).toMatchObject({ success: true, result: expected });
      expect(readVariable()).toBe(variable);
    },
  );

  test("restores TAILOR_PLATFORM_WORKSPACE_ID after a command that fails", async () => {
    login(undefined);
    const failure = new Error("stopped");
    const command = define({
      name: "probe",
      args: z.strictObject({ ...workspaceArgs }),
      run: () => {
        throw failure;
      },
    });

    const result = await runCommand(command, ["-p", "staging"], { deps: fakeCliDeps() });

    expect(result).toMatchObject({ success: false, error: failure });
    expect(readVariable()).toBeUndefined();
  });

  test("leaves TAILOR_PLATFORM_WORKSPACE_ID alone for a command without --workspace-id", async () => {
    login(undefined);
    const command = define({
      name: "probe",
      args: z.strictObject({ profile: arg(z.string().optional(), { alias: "p" }) }),
      run: readVariable,
    });

    const result = await runCommand(command, ["-p", "staging"], { deps: fakeCliDeps() });

    expect(result).toMatchObject({ success: true, result: undefined });
  });
});
