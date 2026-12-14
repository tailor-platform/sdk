import { create } from "@bufbuild/protobuf";
import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { runCommand } from "@politty/zod";
import { MachineUserSummarySchema } from "@tailor-platform/tailor-proto/auth_resource_pb";
import { aroundEach, describe, expect, expectTypeOf, test, vi } from "vitest";
import { loadConfigFile, type LoadedConfig } from "#/cli/config/config-loader";
import { captureStdout } from "#/cli/test-helpers/capture-output";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { jsonMode } from "#/cli/test-helpers/json-mode";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { listCommand, listMachineUsersWith, type MachineUserInfo } from "./list";

vi.mock("#/cli/config/config-loader", () => ({
  loadConfigFile: vi.fn(),
}));

const createdAt = new Date("2024-01-01T00:00:00.000Z");
const updatedAt = new Date("2024-02-01T00:00:00.000Z");

const machineUser = create(MachineUserSummarySchema, {
  id: "9f1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d",
  name: "ci-bot",
  clientId: "client-id",
  createdAt: timestampFromDate(createdAt),
  updatedAt: timestampFromDate(updatedAt),
});

describe("machineuser list", () => {
  let deps: FakeCliDeps;

  aroundEach(async (runTest) => {
    platformLoginForTest({ workspaceId: testWorkspaceId });
    vi.mocked(loadConfigFile).mockResolvedValue({
      kind: "config",
      config: { name: "my-app" } as LoadedConfig,
      plugins: [],
    });

    deps = fakeCliDeps({
      client: mockOperatorClient({
        getApplication: { application: { authNamespace: "auth-ns" } },
        listAuthMachineUsers: { machineUsers: [machineUser], nextPageToken: "" },
      }),
    });

    await runTest();
  });

  test("maps the machine user id returned by the platform", async () => {
    const machineUsers = await listMachineUsersWith(deps);

    expect(machineUsers).toEqual([
      {
        id: "9f1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d",
        name: "ci-bot",
        authNamespace: "auth-ns",
        clientId: "client-id",
        createdAt,
        updatedAt,
        attributes: {},
      },
    ]);
  });

  test("prints the id in json output", async () => {
    using stdout = captureStdout();
    using _json = jsonMode();

    const result = await runCommand(listCommand, [], { deps });

    expect(result.success).toBe(true);
    expect(JSON.parse(stdout.output)).toEqual([
      expect.objectContaining({ id: "9f1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d", name: "ci-bot" }),
    ]);
  });

  test("omits clientSecret from json output", async () => {
    using stdout = captureStdout();
    using _json = jsonMode();

    const result = await runCommand(listCommand, [], { deps });

    expect(result.success).toBe(true);
    expect(stdout.output).not.toContain("clientSecret");
    expect(stdout.output).not.toContain("client-secret");
  });

  test("keeps clientSecret as an optional property of MachineUserInfo so existing code compiles", () => {
    expectTypeOf<MachineUserInfo["clientSecret"]>().toEqualTypeOf<string | undefined>();
  });

  test("never sets clientSecret on the listed machine users", async () => {
    const machineUsers = await listMachineUsersWith(deps);

    expect(machineUsers[0]).not.toHaveProperty("clientSecret");
  });

  test("prints the id column in table output", async () => {
    let output = "";
    using _stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });

    const result = await runCommand(listCommand, [], { deps });

    expect(result.success).toBe(true);
    expect(output).toMatch(/│\s+id\s+│/);
    expect(output).toContain("9f1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d");
    expect(output).toContain("ci-bot");
  });

  test("omits the timestamp columns from table output", async () => {
    let output = "";
    using _stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      output += String(chunk);
      return true;
    });

    const result = await runCommand(listCommand, [], { deps });

    expect(result.success).toBe(true);
    expect(output).not.toContain("createdAt");
    expect(output).not.toContain("updatedAt");
  });
});
