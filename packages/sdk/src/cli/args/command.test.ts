import { arg, runCommand } from "@politty/zod";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { loadWorkspaceId, withWorkspaceSelection } from "#/cli/platform/context";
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

  describe("loadWorkspaceId() in the command", () => {
    type Selection = { "workspace-id"?: string | undefined; profile?: string | undefined };
    type Env = { variable?: string; profile?: string };
    const options = (args: Selection) => ({
      workspaceId: args["workspace-id"],
      profile: args.profile,
    });
    const load = async (
      argv: string[],
      env: Env,
      loadIn = (args: Selection) => loadWorkspaceId(options(args)),
    ) => {
      login(env.variable);
      vi.stubEnv("TAILOR_PLATFORM_PROFILE", env.profile);
      const command = define({
        name: "probe",
        args: z.strictObject({ ...workspaceArgs }),
        run: loadIn,
      });
      return await runCommand(command, argv, { deps: fakeCliDeps() });
    };

    test.each([
      { source: "a typed profile", argv: ["-p", "staging"], env: {}, expected: profileWorkspace },
      {
        source: "a typed profile when the variable is empty",
        argv: ["-p", "staging"],
        env: { variable: "" },
        expected: profileWorkspace,
      },
      {
        source: "--workspace-id when the call passes only the profile",
        argv: ["-w", optionWorkspace, "-p", "staging"],
        env: { variable: variableWorkspace },
        loadIn: () => loadWorkspaceId({ profile: "staging" }),
        expected: optionWorkspace,
      },
      {
        source: "the variable over TAILOR_PLATFORM_PROFILE",
        argv: [],
        env: { variable: variableWorkspace, profile: "staging" },
        expected: variableWorkspace,
      },
      {
        source: "the variable over TAILOR_PLATFORM_PROFILE when --profile is empty",
        argv: ["-p", ""],
        env: { variable: variableWorkspace, profile: "staging" },
        expected: variableWorkspace,
      },
      {
        source: "the call's own workspace ID beside the profile of the command",
        argv: ["-p", "staging"],
        env: {},
        loadIn: () => loadWorkspaceId({ workspaceId: optionWorkspace, profile: "staging" }),
        expected: optionWorkspace,
      },
      {
        source: "the call's own workspace ID beside a profile the command does not have",
        argv: [],
        env: { variable: variableWorkspace },
        loadIn: () => loadWorkspaceId({ workspaceId: variableWorkspace, profile: "staging" }),
        expected: variableWorkspace,
      },
      {
        source: "the variable that the call passes on beside another profile than the command's",
        argv: ["-p", "staging"],
        env: { variable: variableWorkspace },
        loadIn: () => loadWorkspaceId({ workspaceId: variableWorkspace, profile: "other" }),
        expected: variableWorkspace,
      },
    ])("returns the workspace of $source", async ({ argv, env, loadIn, expected }) => {
      expect(await load(argv, env, loadIn)).toMatchObject({ success: true, result: expected });
    });

    test.each([
      { source: "a typed profile", argv: ["-p", "staging"] },
      {
        source: "a typed profile that the command hands on to a script API such as deploy()",
        argv: ["-p", "staging"],
        loadIn: (args: Selection) =>
          withWorkspaceSelection(options(args), () => loadWorkspaceId(options(args))),
      },
      {
        source: "a typed profile that the call leaves out",
        argv: ["-p", "staging"],
        loadIn: () => loadWorkspaceId(),
      },
      {
        source: "a profile that only the call passes",
        argv: [],
        loadIn: () => loadWorkspaceId({ profile: "staging" }),
      },
    ])("throws when $source is for another workspace than the variable", async (row) => {
      const result = await load(row.argv, { variable: variableWorkspace }, row.loadIn);

      expect(result).toMatchObject({
        success: false,
        error: { code: "PROFILE_WORKSPACE_CONFLICT" },
      });
    });
  });

  test("gets no workspace ID from an empty TAILOR_PLATFORM_WORKSPACE_ID", async () => {
    login("");
    const command = define({
      name: "probe",
      args: z.strictObject({ ...workspaceArgs }),
      run: (args) => args["workspace-id"],
    });

    expect(await runCommand(command, [], { deps: fakeCliDeps() })).toMatchObject({
      success: true,
      result: undefined,
    });
  });

  test("uses a --workspace-id that another variable gives over TAILOR_PLATFORM_WORKSPACE_ID", async () => {
    login(variableWorkspace);
    vi.stubEnv("OWN_WORKSPACE_ID", optionWorkspace);
    const command = define({
      name: "probe",
      args: z.strictObject({
        "workspace-id": arg(z.string().optional(), { env: "OWN_WORKSPACE_ID" }),
      }),
      run: (args) => loadWorkspaceId({ workspaceId: args["workspace-id"] }),
    });

    expect(await runCommand(command, [], { deps: fakeCliDeps() })).toMatchObject({
      success: true,
      result: optionWorkspace,
    });
  });

  test("uses the workspace of a --profile that another variable gives", async () => {
    login(undefined);
    vi.stubEnv("OWN_PROFILE", "staging");
    const command = define({
      name: "probe",
      args: z.strictObject({ profile: arg(z.string().optional(), { env: "OWN_PROFILE" }) }),
      run: (args) => loadWorkspaceId({ profile: args.profile }),
    });

    expect(await runCommand(command, [], { deps: fakeCliDeps() })).toMatchObject({
      success: true,
      result: profileWorkspace,
    });
  });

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
