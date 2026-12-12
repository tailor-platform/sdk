import * as path from "pathe";
import { expect, test, vi } from "vitest";
import { captureStderr } from "#/cli/test-helpers/capture-output";
import { deployProgressPrinter, printDeployResult } from "./cli-deploy";
import type { StaticWebsiteDeployProgressEvent } from "#/cli/staticwebsite/deploy";
import type * as LoggerModule from "#/cli/ui/logger";
import type { AppliedDeployResult, DryRunDeployResult } from "./deploy";
import type { DeployProgressEvent, DeployWorkspaceSummary } from "./progress-events";

const logger = await vi.hoisted(async () => {
  const { mockCliLogger } = await import("@tailor-platform/shared/test-helpers/cli-logger");
  const actual = await vi.importActual<typeof LoggerModule>("#/cli/ui/logger");
  return mockCliLogger(actual.logger);
});

vi.mock("#/cli/ui/logger", async (importOriginal) => ({
  ...(await importOriginal<typeof LoggerModule>()),
  logger,
}));

const workspace: DeployWorkspaceSummary = {
  id: "aaaaaaaa-0000-4000-8000-aaaaaaaaaaaa",
  name: "shop",
  folderName: "team",
  region: "us-west",
  organizationId: "33333333-3333-4333-8333-333333333333",
};
const workspaceLabel = `team/shop (us-west, org: ${workspace.organizationId}, id: ${workspace.id})`;

test.each<{ event: DeployProgressEvent; lines: Array<[string, string]> }>([
  {
    event: { type: "workspaceResolved", workspace, selection: "given" },
    lines: [["info", `Using workspace: ${workspaceLabel}`]],
  },
  {
    event: { type: "workspaceResolved", workspace, selection: "saved" },
    lines: [["warn", `Using saved workspace selection: ${workspaceLabel}`]],
  },
  {
    event: { type: "workspaceResolved", workspace, selection: "created" },
    lines: [
      ["success", `Created workspace: ${workspaceLabel}`],
      [
        "info",
        `Reuse this workspace by running \`tailor deploy --workspace-id=${workspace.id} --profile=staging\``,
      ],
      ["info", `Or set TAILOR_PLATFORM_WORKSPACE_ID=${workspace.id}.`],
    ],
  },
  {
    event: { type: "workspaceDefaultsApplied", organizationId: workspace.organizationId },
    lines: [
      [
        "info",
        `Creating the workspace in organization ${workspace.organizationId}, the default set by \`tailor user update\`.`,
      ],
    ],
  },
  { event: { type: "cacheCleaned" }, lines: [["info", "Bundle cache cleaned"]] },
  {
    event: { type: "appIdRecorded", key: "apps/shop", id: "id-1" },
    lines: [["info", "Generated app id for apps/shop: id-1"]],
  },
  {
    event: { type: "appIdRecorded", key: "apps/shop", id: "id-1", movedFrom: "shop" },
    lines: [["info", "Keeping the app id of shop for apps/shop: id-1"]],
  },
  {
    event: { type: "appIdInjected", configPath: "tailor.config.ts", id: "id-1" },
    lines: [["info", "Generated app id and wrote to tailor.config.ts: id-1"]],
  },
  {
    event: { type: "appIdMovedToLock", key: "apps/shop" },
    lines: [["info", "Moved the app id of apps/shop from the config into .github/tailor.lock."]],
  },
  {
    event: { type: "rebuildingForStaticWebsiteUrls" },
    lines: [
      [
        "info",
        "A static website was just created; rebuilding so env resolves to its real URL before the rest of this deploy applies.",
      ],
    ],
  },
  {
    event: {
      type: "customDomainTransferred",
      domain: "www.example.com",
      sourceWorkspaceId: "ws-old",
    },
    lines: [["info", 'Custom domain "www.example.com" was transferred from workspace ws-old.']],
  },
  {
    event: { type: "authConnectionCreated", name: "google" },
    lines: [
      [
        "info",
        'Connection "google" was created. Authorize it with:\n  tailor authconnection authorize --name google\nOr via the Console: tailor authconnection open',
      ],
    ],
  },
  {
    event: { type: "replicationDestinationReady", name: "warehouse", dataset: "acme.tailor" },
    lines: [["success", 'Replication destination "warehouse" can write to acme.tailor.']],
  },
])("prints $event.type as tailor deploy did", ({ event, lines }) => {
  deployProgressPrinter({ profile: "staging" })(event);

  const printed = (["info", "success", "warn", "log"] as const)
    .flatMap((method) =>
      logger[method].mock.calls.map(([message], index) => ({
        line: [method, message],
        order: logger[method].mock.invocationCallOrder[index] ?? 0,
      })),
    )
    .toSorted((a, b) => a.order - b.order);
  expect(printed.map(({ line }) => line)).toEqual(lines);
});

test("prints the type definitions a deploy generated", () => {
  deployProgressPrinter({})({
    type: "typeDefinitionsGenerated",
    configPath: "/repo/tailor.config.ts",
    result: { written: true, path: path.resolve("tailor.d.ts") },
  });

  expect(logger.success).toHaveBeenCalledExactlyOnceWith(
    "Generated type definitions: tailor.d.ts",
    {
      mode: "plain",
    },
  );
});

test.each([
  {
    mode: "human",
    jsonMode: false,
    output: "\rUploading files 1/2 (50%)\rUploading files 1/1 (100%)\n",
  },
  { mode: "JSON", jsonMode: true, output: "" },
])("draws each static website's upload separately in $mode mode", ({ jsonMode, output }) => {
  using stderr = captureStderr();
  const jsonModeBefore = logger.jsonMode;
  logger.jsonMode = jsonMode;
  try {
    const print = deployProgressPrinter({});
    const upload = (staticWebsite: string, event: StaticWebsiteDeployProgressEvent) =>
      print({ type: "staticWebsiteUploadProgress", staticWebsite, upload: event });

    upload("docs", { type: "uploadStarted", total: 2 });
    upload("web", { type: "uploadStarted", total: 1 });
    upload("docs", { type: "fileProcessed", path: "a.html", skipped: false });
    upload("web", { type: "fileProcessed", path: "b.html", skipped: false });
    upload("web", { type: "uploadFinished", total: 1, skipped: 0 });
  } finally {
    logger.jsonMode = jsonModeBefore;
  }

  expect(stderr.output).toBe(output);
});

test("prints the TailorDB migration events of a deploy", () => {
  deployProgressPrinter({})({ type: "dataMigrationsStarted", count: 2 });

  expect(logger.info).toHaveBeenCalledExactlyOnceWith("Executing 2 data migration(s)...");
});

test("prints the pending hooks of a dry run and that it applied nothing", () => {
  const result = {
    status: "dryRun",
    pendingDeployedHooks: [{ pluginId: "hook", application: "app" }, { pluginId: "ws-hook" }],
  } as unknown as DryRunDeployResult;

  printDeployResult(result);

  expect(logger.info.mock.calls).toEqual([
    ['Hook to run after apply: "hook" (app "app")'],
    ['Hook to run after apply: "ws-hook"'],
    ["Dry run enabled. No changes applied."],
  ]);
});

test("prints the finished workflow runs an applied deploy cleaned up before its success", () => {
  const result = { status: "applied", reclaimedWorkflowRuns: 2 } as AppliedDeployResult;

  printDeployResult(result);

  expect(logger.info).toHaveBeenCalledExactlyOnceWith(
    "Removed the resources of 2 finished `workflow run` run(s).",
  );
  expect(logger.success).toHaveBeenCalledExactlyOnceWith("Successfully applied changes.");
  expect(logger.info).toHaveBeenCalledBefore(logger.success);
});
