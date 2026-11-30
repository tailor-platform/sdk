import { timestampFromDate } from "@bufbuild/protobuf/wkt";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  E2E_TEST_WORKSPACE_PREFIX,
  e2eWorkspaceName,
  selectWorkspacesToDelete,
  type CleanupWorkspace,
} from "./cleanup-e2e-selection";

const NOW = new Date("2026-09-07T12:00:00Z");

function workspace(name: string, createdHoursAgo: number | null = 48): CleanupWorkspace {
  return {
    id: `id-${name}`,
    name,
    ...(createdHoursAgo === null
      ? {}
      : { createTime: timestampFromDate(new Date(NOW.getTime() - createdHoursAgo * 3_600_000)) }),
  };
}

describe("selectWorkspacesToDelete", () => {
  test("keeps only the recognized e2e prefixes", () => {
    const mine = [
      workspace("e2e-ws-abc"),
      workspace("template-e2e-1"),
      workspace("sdk-ci-1-slug"),
      workspace("sdk-ci-migration-1"),
    ];
    const theirs = [workspace("production"), workspace("my-app-pr-42"), workspace("old-e2e-ws-1")];

    expect(selectWorkspacesToDelete([...mine, ...theirs], {}, NOW)).toEqual(mine);
  });

  test("scopes to the exact run-id segment, not a substring of it", () => {
    const target = workspace("e2e-ws-123-sdk-mabc");
    const longerRunId = workspace("e2e-ws-1234-sdk-mabc");
    const runIdElsewhere = workspace("e2e-ws-999-sdk-123");

    const selected = selectWorkspacesToDelete(
      [target, longerRunId, runIdElsewhere],
      { runId: "123-sdk" },
      NOW,
    );

    expect(selected).toEqual([target]);
  });

  test("matches every workspace a run creates, including the migration target", () => {
    const primary = workspace("e2e-ws-123-sdk-mabc");
    const migrationTarget = workspace("e2e-ws-123-sdk-mabc-migration-target");
    const template = workspace("template-e2e-123-template");

    const selected = selectWorkspacesToDelete(
      [primary, migrationTarget, template],
      { runId: "123-sdk" },
      NOW,
    );

    expect(selected).toEqual([primary, migrationTarget]);
  });

  test("matches a run id that ends the name with no trailing segment", () => {
    const template = workspace("template-e2e-123-template");

    expect(selectWorkspacesToDelete([template], { runId: "123-template" }, NOW)).toEqual([
      template,
    ]);
  });

  test("matches every workspace a run creates under a bare run id", () => {
    const all = [
      workspace("e2e-ws-123-sdk-mabc"),
      workspace("template-e2e-123-template"),
      workspace("e2e-ws-1234-sdk-mghi"),
    ];

    expect(selectWorkspacesToDelete(all, { runId: "123" }, NOW)).toEqual(all.slice(0, 2));
  });

  test("matches sdk-ci-migration-<runId> by its own run id", () => {
    // `sdk-ci-migration-` has to be recognized on its own: with only `sdk-ci-`
    // the remainder would be "migration-123" and never match run id "123".
    const migration = workspace("sdk-ci-migration-123");

    expect(selectWorkspacesToDelete([migration], { runId: "123" }, NOW)).toEqual([migration]);
    expect(selectWorkspacesToDelete([migration], { runId: "12" }, NOW)).toEqual([]);
  });

  test("importing the selection module runs no CLI entrypoint", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    vi.resetModules();

    await import("./cleanup-e2e-selection");

    expect(log).not.toHaveBeenCalled();
    log.mockRestore();
  });

  test("selects only run-id-less workspaces old enough in local-orphan mode", () => {
    const orphan = workspace("e2e-ws-mabc");
    const fresh = workspace("e2e-ws-mdef", 1);
    const fromCi = workspace("e2e-ws-123-sdk-mabc");
    const unknownAge = workspace("e2e-ws-mghi", null);

    const selected = selectWorkspacesToDelete(
      [orphan, fresh, fromCi, unknownAge],
      { localOrphans: true, minAgeHours: 24 },
      NOW,
    );

    expect(selected).toEqual([orphan]);
  });

  test("selects every recognized workspace when unscoped", () => {
    const all = [workspace("e2e-ws-mabc"), workspace("e2e-ws-123-sdk-mabc")];

    expect(selectWorkspacesToDelete(all, {}, NOW)).toEqual(all);
  });
});

describe("e2eWorkspaceName", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("names a CI run's workspaces so the cleanup selects them for that run only", () => {
    vi.stubEnv("TAILOR_PLATFORM_E2E_RUN_ID", "123-sdk");
    const named = [
      workspace(e2eWorkspaceName("mabc")),
      workspace(e2eWorkspaceName("mabc", { suffix: "redeploy" })),
    ];

    expect(named[1]?.name).toBe(`${E2E_TEST_WORKSPACE_PREFIX}123-sdk-mabc-redeploy`);
    expect(selectWorkspacesToDelete(named, { runId: "123-sdk" }, NOW)).toEqual(named);
    expect(selectWorkspacesToDelete(named, { runId: "124-sdk" }, NOW)).toEqual([]);
  });

  test("falls back to the GitHub run id", () => {
    vi.stubEnv("TAILOR_PLATFORM_E2E_RUN_ID", undefined);
    vi.stubEnv("GITHUB_RUN_ID", "456");

    expect(e2eWorkspaceName("mabc")).toBe(`${E2E_TEST_WORKSPACE_PREFIX}456-mabc`);
  });

  test("leaves the run id out without a run id variable so the local-orphan sweep selects the workspace", () => {
    vi.stubEnv("TAILOR_PLATFORM_E2E_RUN_ID", undefined);
    vi.stubEnv("GITHUB_RUN_ID", undefined);
    const local = workspace(e2eWorkspaceName("mabc"));

    expect(local.name).toBe(`${E2E_TEST_WORKSPACE_PREFIX}mabc`);
    expect(selectWorkspacesToDelete([local], { localOrphans: true, minAgeHours: 24 }, NOW)).toEqual(
      [local],
    );
  });
});
