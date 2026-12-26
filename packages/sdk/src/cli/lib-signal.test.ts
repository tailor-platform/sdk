import { MethodOptions_IdempotencyLevel } from "@bufbuild/protobuf/wkt";
import { OperatorService } from "@tailor-platform/tailor-proto/service_pb";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { defaultCliDeps } from "#/cli/platform/deps";
import { neverAnswers } from "#/cli/test-helpers/deadline-read";
import { mockOperatorClient } from "#/cli/test-helpers/operator-client";
import { platformLoginForTest, testWorkspaceId } from "#/cli/test-helpers/platform-login";
import { createExecutor } from "#/configure/services/executor/index";
import { scheduleTrigger } from "#/configure/services/executor/trigger/schedule";
import * as lib from "./lib";
import type { loadConfigFile } from "#/cli/config/config-loader";
import type { CallOptions } from "@connectrpc/connect";

type SentRequest = { method: string; signal: AbortSignal | undefined };

const sent: SentRequest[] = [];
let clientCreated: () => void = () => {};

const readMethods = new Set(
  OperatorService.methods
    .filter((method) => method.idempotency === MethodOptions_IdempotencyLevel.NO_SIDE_EFFECTS)
    .map((method) => method.localName),
);
const operatorMethods = new Set(OperatorService.methods.map((method) => method.localName));

const silentClient = new Proxy(mockOperatorClient({}), {
  get(_target, property) {
    if (typeof property !== "string" || !operatorMethods.has(property)) return undefined;
    return (_request: unknown, options?: CallOptions) => {
      sent.push({ method: property, signal: options?.signal });
      return neverAnswers(options?.signal);
    };
  },
});

vi.mock(import("#/cli/config/config-loader"), async (original) => ({
  ...(await original()),
  loadConfigFile: async () =>
    ({ kind: "config", config: { name: "my-app" }, plugins: [] }) as unknown as Awaited<
      ReturnType<typeof loadConfigFile>
    >,
}));

const executor = createExecutor({
  name: "my-executor",
  trigger: scheduleTrigger({ cron: "0 12 * * *" }),
  operation: { kind: "function", body: () => {} },
});
const workspaceId = testWorkspaceId;
const organizationId = "22222222-3333-4444-8555-666666666666";
const folderId = "33333333-4444-4555-8666-777777777777";
const email = "user@example.com";

type Export = keyof typeof lib;
type Row = [name: Export, call: (signal: AbortSignal) => Promise<unknown>];

const rows: Row[] = [
  ["createFolder", (signal) => lib.createFolder({ organizationId, name: "f", signal })],
  [
    "createWorkspace",
    (signal) => lib.createWorkspace({ name: "my-workspace", region: "us-west", signal }),
  ],
  ["deleteFolder", (signal) => lib.deleteFolder({ organizationId, folderId, signal })],
  ["deleteWorkspace", (signal) => lib.deleteWorkspace({ workspaceId, signal })],
  ["getAppHealth", (signal) => lib.getAppHealth({ name: "app", workspaceId, signal })],
  ["getExecutor", (signal) => lib.getExecutor({ executor, workspaceId, signal })],
  ["getExecutorJob", (signal) => lib.getExecutorJob({ executor, jobId: "j", workspaceId, signal })],
  ["getFolder", (signal) => lib.getFolder({ organizationId, folderId, signal })],
  ["getFunctionRegistry", (signal) => lib.getFunctionRegistry({ name: "f", workspaceId, signal })],
  [
    "getMachineUserToken",
    (signal) => lib.getMachineUserToken({ name: "auth/bot", workspaceId, signal }),
  ],
  ["getOAuth2Client", (signal) => lib.getOAuth2Client({ name: "auth/c", workspaceId, signal })],
  ["getOrganization", (signal) => lib.getOrganization({ organizationId, signal })],
  ["getSandbox", (signal) => lib.getSandbox({ name: "s", workspaceId, signal })],
  [
    "getSandboxExecution",
    (signal) => lib.getSandboxExecution({ executionId: "e", workspaceId, signal }),
  ],
  ["getWorkflow", (signal) => lib.getWorkflow({ workflow: { name: "wf" }, workspaceId, signal })],
  [
    "getWorkflowExecution",
    (signal) => lib.getWorkflowExecution({ executionId: "e", workspaceId, signal }),
  ],
  ["getWorkspace", (signal) => lib.getWorkspace({ workspaceId, signal })],
  ["inviteUser", (signal) => lib.inviteUser({ email, role: "viewer", workspaceId, signal })],
  ["listApps", (signal) => lib.listApps({ workspaceId, signal })],
  ["listExecutorJobs", (signal) => lib.listExecutorJobs({ executor, workspaceId, signal })],
  ["listExecutors", (signal) => lib.listExecutors({ workspaceId, signal })],
  ["listFolders", (signal) => lib.listFolders({ organizationId, signal })],
  ["listFunctionRegistries", (signal) => lib.listFunctionRegistries({ workspaceId, signal })],
  ["listMachineUsers", (signal) => lib.listMachineUsers({ workspaceId, signal })],
  ["listOAuth2Clients", (signal) => lib.listOAuth2Clients({ workspaceId, signal })],
  ["listOrganizations", (signal) => lib.listOrganizations({ signal })],
  ["listSandboxes", (signal) => lib.listSandboxes({ workspaceId, signal })],
  [
    "listSandboxExecutions",
    (signal) => lib.listSandboxExecutions({ name: "s", workspaceId, signal }),
  ],
  ["listUsers", (signal) => lib.listUsers({ workspaceId, signal })],
  ["listWebhookExecutors", (signal) => lib.listWebhookExecutors({ workspaceId, signal })],
  ["listWorkflowExecutions", (signal) => lib.listWorkflowExecutions({ workspaceId, signal })],
  ["listWorkflows", (signal) => lib.listWorkflows({ workspaceId, signal })],
  ["listWorkspaces", (signal) => lib.listWorkspaces({ signal })],
  [
    "listWorkspacesOfUser",
    (signal) => lib.listWorkspacesOfUser("tester@example.com", undefined, { signal }),
  ],
  ["organizationTree", (signal) => lib.organizationTree({ organizationId, signal })],
  ["removeUser", (signal) => lib.removeUser({ email, workspaceId, signal })],
  ["restoreWorkspace", (signal) => lib.restoreWorkspace({ workspaceId, signal })],
  ["resumeWorkflow", (signal) => lib.resumeWorkflow({ executionId: "e", workspaceId, signal })],
  [
    "rotateMachineUserSecret",
    (signal) => lib.rotateMachineUserSecret({ name: "auth/m", workspaceId, signal }),
  ],
  ["triggerExecutor", (signal) => lib.triggerExecutor({ executor, workspaceId, signal })],
  ["updateFolder", (signal) => lib.updateFolder({ organizationId, folderId, name: "f", signal })],
  ["updateOrganization", (signal) => lib.updateOrganization({ organizationId, name: "o", signal })],
  ["updateUser", (signal) => lib.updateUser({ email, role: "viewer", workspaceId, signal })],
  [
    "startWorkflow",
    (signal) =>
      lib.startWorkflow({
        workflow: { name: "wf", mainJob: { body: () => undefined } },
        invoker: "admin",
        workspaceId,
        signal,
      }),
  ],
  ["show", (signal) => lib.show({ workspaceId, signal })],
  ["truncate", (signal) => lib.truncate({ workspaceId, namespace: "tailordb", signal })],
  [
    "rotateIdPClientSecret",
    (signal) => lib.rotateIdPClientSecret({ name: "idp/c", workspaceId, signal }),
  ],
  [
    "resyncIdPClientSecret",
    (signal) => lib.resyncIdPClientSecret({ name: "idp/c", workspaceId, signal }),
  ],
];

const exportsWithOwnSignalTests = new Set<Export>([
  "apiCall",
  "apply",
  "assertNoActiveScriptWorkflow",
  "createProfile",
  "deploy",
  "deployStaticWebsite",
  "executeScript",
  "loadAccessToken",
  "query",
  "remove",
  "runFunctionWatch",
  "runWorkflowJobAsTemporaryWorkflow",
  "waitForExecution",
  "waitWorkflowExecution",
  "watchExecutorJob",
  "withCommandDeployLock",
  "withScriptWorkflow",
]);

const exportsSendingNoPlatformRequest = new Set<Export>([
  "analyzeApplication",
  "annotateTerminalError",
  "appIdLockKey",
  "arg",
  "assertWritable",
  "buildOptionsOf",
  "bundleMigrationScript",
  "bundleSeedDumpScript",
  "bundleSeedScript",
  "canPrompt",
  "chunkSeedData",
  "collectWarnings",
  "compareLocalTypesWithSnapshot",
  "compareSnapshots",
  "createCommonArgs",
  "createSnapshotFromLocalTypes",
  "defineAppCommand",
  "defineCommand",
  "ensureConfigId",
  "errorToJson",
  "extractOwnedNamespaces",
  "findAppIdLock",
  "formatDiffSummary",
  "formatMigrationDiff",
  "generate",
  "generateUserTypes",
  "generateWorkspaceUserTypes",
  "getExecutorWaitFailureMessage",
  "getLatestMigrationNumber",
  "getMigrationDirPath",
  "getMigrationFilePath",
  "getMigrationFiles",
  "getNamespacesWithMigrations",
  "getNextMigrationNumber",
  "hasChanges",
  "initOperatorClient",
  "isPluginGeneratedTable",
  "listLoggedInUsers",
  "listProfileInfos",
  "loadConfig",
  "loadConfigFile",
  "loadEnvFiles",
  "loadEnvFilesFromArgv",
  "loadSeedContext",
  "loadTailorDBNamespaces",
  "loadWorkspaceId",
  "lockVersionFor",
  "logBetaWarning",
  "migrateGenerate",
  "parseAppIds",
  "parseLockWorkspaces",
  "planAppIds",
  "platformConfigFromEnv",
  "printTruncateProgress",
  "printTypeDefinitions",
  "reconstructSnapshotFromMigrations",
  "removeAdoptedConfigIds",
  "renderUploadProgress",
  "resolveAppId",
  "runCommand",
  "runMain",
  "serializeError",
  "settleCredentialRefreshes",
  "untilInterrupted",
  "withSourceLocation",
]);

describe("programmatic API functions that call the Platform", () => {
  beforeEach(() => {
    vi.spyOn(defaultCliDeps, "initOperatorClient").mockImplementation(async () => {
      clientCreated();
      return silentClient;
    });
    sent.length = 0;
    platformLoginForTest({ workspaceId, defaults: { organizationId, folderId } });
  });

  test.each(rows)(
    "%s, aborted once it has its client, rejects with the reason and sends no change",
    async (_name, call) => {
      const controller = new AbortController();
      const reason = new Error("stopped");
      let created = false;
      clientCreated = () => {
        created = true;
        controller.abort(reason);
      };

      await expect(call(controller.signal)).rejects.toBe(reason);
      expect(created).toBe(true);
      expect(
        sent.filter((request) => !readMethods.has(request.method) || !request.signal?.aborted),
      ).toEqual([]);
    },
  );
});

test("every function export of lib is a row, has signal tests of its own, or sends no Platform request", () => {
  const listed = new Set<string>([
    ...rows.map(([name]) => name),
    ...exportsWithOwnSignalTests,
    ...exportsSendingNoPlatformRequest,
  ]);
  const unlisted = Object.entries(lib)
    .filter(([name, value]) => typeof value === "function" && !listed.has(name))
    .map(([name]) => name);
  expect(unlisted).toEqual([]);
});
