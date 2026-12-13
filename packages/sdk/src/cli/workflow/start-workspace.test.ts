import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { fakeCliDeps, type FakeCliDeps } from "#/cli/test-helpers/cli-deps";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { silenceLogger } from "#/cli/test-helpers/silence-logger";
import { writeWorkspaceProject } from "#/cli/test-helpers/workspace-config";
import { startWorkflowByName, startWorkflowWith } from "./start";

describe("workflow start with a workspace config", () => {
  let dir: string;
  let configPath: string;
  let mock: ReturnType<typeof workspaceClient>;
  let deps: FakeCliDeps;

  function workspaceClient() {
    return mockOperatorClient({
      getWorkflowByName: { workflow: { id: "workflow-id", name: "close-books" } },
      startWorkflow: { executionId: "execution-id" },
    });
  }

  beforeEach(() => {
    dir = tempDirForTest(".workspace-start-", { parent: import.meta.dirname });
    configPath = writeWorkspaceProject(dir);
    vi.stubEnv("TAILOR_PLATFORM_PROFILE", undefined);
    vi.stubEnv("TAILOR_PLATFORM_MACHINE_USER_NAME", undefined);
    vi.stubEnv("TAILOR_BUILD_OUTPUT_DIR", path.join(dir, ".tailor"));
    silenceLogger("log", "info", "success", "warn", "debug");
    mock = workspaceClient();
    platformLoginForTest({ workspaceId: testWorkspaceId });
    deps = fakeCliDeps({ client: mock });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  const invokerOf = () => mock.startWorkflow.mock.calls[0]?.[0].authInvoker;

  test("starts as the Auth service that defines the machine user", async () => {
    await startWorkflowByName(deps, { name: "close-books", machineUser: "seeder", configPath });

    expect(invokerOf()).toMatchObject({ namespace: "corp-auth", machineUserName: "seeder" });
  });

  test("starts as the Auth service a qualified machine user names", async () => {
    await startWorkflowByName(deps, {
      name: "close-books",
      machineUser: "partner-auth/admin",
      configPath,
    });

    expect(invokerOf()).toMatchObject({ namespace: "partner-auth", machineUserName: "admin" });
  });

  test("rejects a machine user name that several Auth services define", async () => {
    await expect(
      startWorkflowByName(deps, { name: "close-books", machineUser: "admin", configPath }),
    ).rejects.toMatchObject({ code: "MACHINE_USER_AMBIGUOUS" });
    expect(mock.startWorkflow).not.toHaveBeenCalled();
  });

  test("starts a typed workflow as the invoker object's Auth service", async () => {
    await startWorkflowWith(deps, {
      workflow: { name: "close-books", mainJob: { body: () => undefined } },
      invoker: { namespace: "partner-auth", machineUserName: "admin" },
      configPath,
    });

    expect(invokerOf()).toMatchObject({ namespace: "partner-auth", machineUserName: "admin" });
  });
});
