import * as fs from "node:fs";
import { tempDir, tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, onTestFinished, test, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  ensureConfigIdForDeploy: vi.fn(),
  loadConfig: vi.fn(),
  removeConfigId: vi.fn(),
  resolveDeployWorkspace: vi.fn(),
  warnMissingAppId: vi.fn(),
}));

vi.mock("#/cli/config/config-loader", () => ({
  loadConfigFile: async (configPath: string) => ({
    kind: "config",
    ...(await mocks.loadConfig(configPath)),
  }),
}));

vi.mock("./config-id-injector", () => ({
  ensureConfigIdForDeploy: mocks.ensureConfigIdForDeploy,
  removeConfigId: mocks.removeConfigId,
  uuidRegex: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  warnMissingAppId: mocks.warnMissingAppId,
}));

vi.mock("./workspace", () => ({
  resolveDeployWorkspace: mocks.resolveDeployWorkspace,
}));

import { deploy } from "./deploy";
import { buildDeploymentTargets, loadDeployConfigs } from "./deployment-target";
import { withDeployProgress } from "./progress";
import type { AppIdMoveConfirmation } from "./app-id-lock";
import type { DeployProgressEvent } from "./progress-events";

const firstConfigPath = "src/cli/deploy/__test_fixtures__/tailor.config.ts";
const secondConfigPath = "src/cli/deploy/__test_fixtures__/single-evaluation.config.ts";

function deferConfigPreparation() {
  const firstPrepared = Promise.withResolvers<void>();
  const secondPrepared = Promise.withResolvers<void>();
  mocks.ensureConfigIdForDeploy.mockImplementation(({ configPath }: { configPath: string }) =>
    configPath.endsWith(firstConfigPath) ? firstPrepared.promise : secondPrepared.promise,
  );
  return { firstPrepared, secondPrepared };
}

describe("multi-config deploy preflight", () => {
  test("waits for every config ID preparation before importing any config", async () => {
    const { firstPrepared, secondPrepared } = deferConfigPreparation();
    mocks.loadConfig.mockImplementation(async (configPath: string) => ({
      config: {
        id: "11111111-1111-4111-8111-111111111111",
        name: configPath,
        path: configPath,
      },
      plugins: [],
    }));
    const workspaceError = new Error("workspace resolution stopped deploy");
    mocks.resolveDeployWorkspace.mockRejectedValue(workspaceError);

    // oxlint-disable-next-line typescript/no-deprecated -- the deprecated form keeps working until v3
    const deployment = deploy({ configPath: `${firstConfigPath},${secondConfigPath}` });

    await vi.waitFor(() => expect(mocks.ensureConfigIdForDeploy).toHaveBeenCalledTimes(2));
    firstPrepared.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mocks.loadConfig).not.toHaveBeenCalled();

    secondPrepared.resolve();
    await expect(deployment).rejects.toBe(workspaceError);
    expect(mocks.loadConfig).toHaveBeenCalledTimes(2);
  });

  test("reports a config that fails to load only after every config settled", async () => {
    const loadError = new Error("the first config failed to load");
    const secondLoad = Promise.withResolvers<never>();
    mocks.loadConfig.mockImplementation((configPath: string) =>
      configPath.endsWith(firstConfigPath) ? Promise.reject(loadError) : secondLoad.promise,
    );
    const reported = vi.fn();

    const loading = loadDeployConfigs({
      configPaths: [firstConfigPath, secondConfigPath],
      dryRun: false,
      buildOnly: true,
    }).catch(reported);

    await vi.waitFor(() => expect(mocks.loadConfig).toHaveBeenCalledTimes(2));
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(reported).not.toHaveBeenCalled();

    secondLoad.reject(new Error("the second config failed to load"));
    await loading;
    expect(reported).toHaveBeenCalledExactlyOnceWith(loadError);
  });

  test("preserves the preparation barrier when deployment targets load configs", async () => {
    const { firstPrepared, secondPrepared } = deferConfigPreparation();
    const loadError = new Error("config loading stopped build");
    mocks.loadConfig.mockRejectedValue(loadError);

    const targets = buildDeploymentTargets({
      configPaths: [firstConfigPath, secondConfigPath],
      dryRun: false,
      buildOnly: false,
      noCache: false,
      cacheDir: "cache",
    });
    const targetError = targets.catch((error: unknown) => error);

    await vi.waitFor(() => expect(mocks.ensureConfigIdForDeploy).toHaveBeenCalledTimes(2));
    firstPrepared.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(mocks.loadConfig).not.toHaveBeenCalled();

    secondPrepared.resolve();
    await expect(targetError).resolves.toBe(loadError);
    expect(mocks.loadConfig).toHaveBeenCalledTimes(2);
  });

  test("resolves the app id from a governing lock instead of preparing the config", async () => {
    using tmp = tempDir("deploy-lock-");
    const root = tmp.dir;
    const lockedId = "22222222-2222-4222-8222-222222222222";
    fs.mkdirSync(path.join(root, ".github"));
    fs.writeFileSync(
      path.join(root, ".github/tailor.lock"),
      JSON.stringify({ version: 2, targets: [], appIds: { "tailor.config.ts": lockedId } }),
    );
    const configPath = path.join(root, "tailor.config.ts");
    fs.writeFileSync(configPath, "");
    mocks.loadConfig.mockResolvedValue({
      config: { id: undefined, name: "app", path: configPath },
      plugins: [],
    });

    const [loaded] = await loadDeployConfigs({
      configPaths: [configPath],
      dryRun: true,
      buildOnly: false,
    });

    expect(loaded).toMatchObject({ kind: "config", config: { id: lockedId } });
    expect(mocks.ensureConfigIdForDeploy).not.toHaveBeenCalled();
    expect(mocks.warnMissingAppId).not.toHaveBeenCalled();
  });

  test("rejects incomplete preloaded config batches", async () => {
    mocks.ensureConfigIdForDeploy.mockResolvedValue(undefined);
    mocks.loadConfig.mockRejectedValue(new Error("unexpected config load"));
    const providedConfig = {
      config: { id: undefined, name: firstConfigPath, path: firstConfigPath },
      plugins: [],
    } as unknown as NonNullable<
      Parameters<typeof buildDeploymentTargets>[0]["loadedConfigs"]
    >[number];

    await expect(
      buildDeploymentTargets({
        configPaths: [firstConfigPath, secondConfigPath],
        loadedConfigs: [providedConfig],
        dryRun: false,
        buildOnly: false,
        noCache: false,
        cacheDir: "cache",
      }),
    ).rejects.toThrow("loadedConfigs must contain exactly one entry for every configPath");
  });
});

describe("app id progress", () => {
  const LOCKED_ID = "33333333-3333-4333-8333-333333333333";

  function collectEvents() {
    const events: DeployProgressEvent[] = [];
    return {
      events,
      run: <T>(fn: () => Promise<T>) => withDeployProgress((event) => events.push(event), fn),
    };
  }

  function writeRepository(appIds: Record<string, string>, configKeys: readonly string[]) {
    vi.stubEnv("TAILOR_CI_ALLOW_ID_INJECTION", "true");
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const root = tempDirForTest("deploy-lock-");
    fs.mkdirSync(path.join(root, ".github"));
    fs.writeFileSync(
      path.join(root, ".github/tailor.lock"),
      JSON.stringify({ version: 2, targets: [], appIds }),
    );
    for (const key of configKeys) {
      fs.mkdirSync(path.dirname(path.join(root, key)), { recursive: true });
      fs.writeFileSync(path.join(root, key), "");
    }
    return (key: string) => path.join(root, key);
  }

  function loadConfigsWithIds(ids: Record<string, string | undefined>) {
    mocks.loadConfig.mockImplementation(async (configPath: string) => ({
      config: { id: ids[configPath], name: "app", path: configPath },
      plugins: [],
    }));
  }

  test.each([true, false])(
    "reports the app id written into a lock-less config only when injected is %s",
    async (injected) => {
      mocks.ensureConfigIdForDeploy.mockResolvedValue({ id: LOCKED_ID, injected });
      loadConfigsWithIds({});
      const { events, run } = collectEvents();

      await run(() =>
        loadDeployConfigs({ configPaths: [firstConfigPath], dryRun: false, buildOnly: false }),
      );

      expect(events).toEqual(
        injected
          ? [{ type: "appIdInjected", configPath: path.resolve(firstConfigPath), id: LOCKED_ID }]
          : [],
      );
    },
  );

  test("reports the ids it records in the lock, then the config ids it moves there", async () => {
    const configPath = writeRepository({}, ["a/tailor.config.ts", "b/tailor.config.ts"]);
    const adopted = configPath("a/tailor.config.ts");
    const fresh = configPath("b/tailor.config.ts");
    loadConfigsWithIds({ [adopted]: LOCKED_ID });
    mocks.removeConfigId.mockResolvedValue(true);
    const { events, run } = collectEvents();

    const loaded = await run(() =>
      loadDeployConfigs({ configPaths: [adopted, fresh], dryRun: false, buildOnly: false }),
    );

    const freshId = loaded[1]?.kind === "config" ? loaded[1].config.id : undefined;
    expect(freshId).toEqual(expect.any(String));
    expect(events).toEqual([
      { type: "appIdRecorded", key: "b/tailor.config.ts", id: freshId },
      { type: "appIdMovedToLock", key: "a/tailor.config.ts" },
    ]);
  });

  test("asks confirmAppIdMove whether a config moved and reports the id it keeps", async () => {
    const moved = writeRepository({ "old/tailor.config.ts": LOCKED_ID }, ["new/tailor.config.ts"])(
      "new/tailor.config.ts",
    );
    loadConfigsWithIds({});
    const confirmAppIdMove = vi.fn<AppIdMoveConfirmation>(async () => true);
    const { events, run } = collectEvents();

    const [loaded] = await run(() =>
      loadDeployConfigs({
        configPaths: [moved],
        dryRun: false,
        buildOnly: false,
        confirmAppIdMove,
      }),
    );

    expect(confirmAppIdMove).toHaveBeenCalledWith({
      from: "old/tailor.config.ts",
      to: "new/tailor.config.ts",
    });
    expect(loaded).toMatchObject({ config: { id: LOCKED_ID } });
    expect(events).toEqual([
      {
        type: "appIdRecorded",
        key: "new/tailor.config.ts",
        id: LOCKED_ID,
        movedFrom: "old/tailor.config.ts",
      },
    ]);
  });
});
