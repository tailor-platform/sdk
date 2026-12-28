import * as fs from "node:fs";
import { tempDir, tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { aroundAll, aroundEach, describe, expect, test, vi } from "vitest";
import { setupAutofix } from "./autofix";
import {
  type AutofixState,
  type checkGitHub as CheckGitHub,
  findAutofixDrift,
  findTargetDrift,
  resolveWithinRoot,
  type TargetState,
} from "./check";
import { setupTarget, type BranchSetupOptions } from "./generate";
import { LOCK_VERSION, type LockAutofix, type LockTarget, hashContent, writeLock } from "./lock";
import { AUTOFIX_WORKFLOW_FILE, TEMPLATE_VERSION } from "./templates";
import { autofixLockEntry, autofixSetupOptions } from "./test-helpers/autofix";
import type { logger as Logger } from "@tailor-platform/sdk/cli";

const baseTarget = (overrides: Partial<LockTarget> = {}): LockTarget => ({
  kind: "branch",
  workspaceName: "my-app",
  file: ".github/workflows/tailor-my-app.yml",
  templateVersion: TEMPLATE_VERSION,
  inputs: {
    branch: "main",
    tagPattern: null,
    environment: "my-app",
    dir: ".",
    packageManager: "pnpm",
  },
  generatedIds: [],
  contentHash: "sha256:abc",
  ...overrides,
});

const cleanState = (overrides: Partial<TargetState> = {}): TargetState => ({
  fileExists: true,
  currentHash: "sha256:abc",
  configExists: true,
  defaultBranch: "main",
  templateVersion: TEMPLATE_VERSION,
  erdNamespaces: ["tailordb"],
  reservedIds: [],
  ...overrides,
});

describe("findTargetDrift", () => {
  test.each<[string, Partial<LockTarget>, Partial<TargetState>, string[]]>([
    ["no findings when in sync", {}, {}, []],
    ["reports a missing file", {}, { fileExists: false }, ["missing-file"]],
    [
      "reports a hand-edited file via hash mismatch",
      {},
      { currentHash: "sha256:zzz" },
      ["hand-edit"],
    ],
    [
      "does not report hand-edit when the file is missing",
      {},
      { fileExists: false, currentHash: null },
      ["missing-file"],
    ],
    [
      "reports a hand edit named by the managed parts it changed",
      {},
      { currentHash: "sha256:zzz", editedParts: ["on"] },
      ["hand-edit"],
    ],
    [
      "reports a job or step of the user's that uses the reserved tailor- prefix",
      {},
      { reservedIds: ["tailor-deploy/tailor-build-frontend"] },
      ["reserved-id"],
    ],
    [
      "reports an outdated template version",
      { templateVersion: TEMPLATE_VERSION - 1 },
      {},
      ["template-version"],
    ],
    [
      "reports a missing config under the recorded dir",
      {},
      { configExists: false },
      ["config-dir"],
    ],
    [
      "reports a default-branch drift for branch targets",
      {},
      { defaultBranch: "develop" },
      ["default-branch"],
    ],
    [
      "skips default-branch drift for tag targets",
      { kind: "tag", inputs: { ...baseTarget().inputs, branch: null } },
      { defaultBranch: "develop" },
      [],
    ],
    [
      "skips default-branch drift when the branch cannot be detected",
      {},
      { defaultBranch: null },
      [],
    ],
    [
      "skips default-branch drift when branch was explicitly set",
      { inputs: { ...baseTarget().inputs, branch: "staging", branchAutoDetected: false } },
      { defaultBranch: "main" },
      [],
    ],
    [
      "reports default-branch drift when branchAutoDetected is true",
      { inputs: { ...baseTarget().inputs, branch: "main", branchAutoDetected: true } },
      { defaultBranch: "develop" },
      ["default-branch"],
    ],
    [
      "reports default-branch drift when branchAutoDetected is undefined (legacy lock)",
      { inputs: { ...baseTarget().inputs, branchAutoDetected: undefined } },
      { defaultBranch: "develop" },
      ["default-branch"],
    ],
  ])("%s", (_name, targetOverrides, stateOverrides, expectedRules) => {
    const findings = findTargetDrift(baseTarget(targetOverrides), cleanState(stateOverrides));
    expect(findings.map((f) => f.rule)).toEqual(expectedRules);
  });

  test("reports default-branch drift for preview targets", () => {
    const findings = findTargetDrift(
      baseTarget({ kind: "preview", inputs: { ...baseTarget().inputs, branchAutoDetected: true } }),
      cleanState({ defaultBranch: "develop" }),
    );
    expect(findings.map((f) => f.rule)).toEqual(["default-branch"]);
  });

  test("skips default-branch drift for preview when branch was explicitly set", () => {
    const findings = findTargetDrift(
      baseTarget({
        kind: "preview",
        inputs: { ...baseTarget().inputs, branch: "staging", branchAutoDetected: false },
      }),
      cleanState({ defaultBranch: "main" }),
    );
    expect(findings).toEqual([]);
  });

  test("reports ERD namespace drift when preview namespaces changed", () => {
    const findings = findTargetDrift(
      baseTarget({
        inputs: {
          ...baseTarget().inputs,
          erdPreview: true,
          erdNamespaces: ["tailordb"],
        },
      }),
      cleanState({ erdNamespaces: ["tailordb", "analyticsdb"] }),
    );
    expect(findings.map((f) => f.rule)).toEqual(["erd-namespaces"]);
  });

  test("does not report ERD namespace drift when the config is missing", () => {
    const findings = findTargetDrift(
      baseTarget({
        inputs: {
          ...baseTarget().inputs,
          erdPreview: true,
          erdNamespaces: ["tailordb"],
        },
      }),
      cleanState({ configExists: false, erdNamespaces: null }),
    );
    expect(findings.map((f) => f.rule)).toEqual(["config-dir"]);
  });

  test.each([
    ["an older whole-file", "sha256:abc", /older setup version.*--force once/],
    ["a managed-part", "managed-v1:sha256:abc", /SDK-managed parts/],
  ])("explains a hand edit against %s lock hash", (_name, contentHash, message) => {
    const findings = findTargetDrift(
      baseTarget({ contentHash }),
      cleanState({ currentHash: "sha256:zzz" }),
    );
    expect(findings.map((f) => f.rule)).toEqual(["hand-edit"]);
    expect(findings[0]?.message).toMatch(message);
  });

  test("points an outdated template at `tailor setup update`", () => {
    const findings = findTargetDrift(
      baseTarget({ templateVersion: TEMPLATE_VERSION - 1 }),
      cleanState(),
    );
    expect(findings[0]?.message).toMatch(/Run `tailor setup update`/);
  });

  test("accumulates multiple findings", () => {
    const findings = findTargetDrift(
      baseTarget({ templateVersion: TEMPLATE_VERSION - 1 }),
      cleanState({ currentHash: "sha256:zzz", defaultBranch: "develop" }),
    );
    expect(findings.map((f) => f.rule).toSorted()).toEqual(
      ["default-branch", "hand-edit", "template-version"].toSorted(),
    );
  });

  test("reports migration-drift when migrations were added", () => {
    const findings = findTargetDrift(
      baseTarget({ inputs: { ...baseTarget().inputs, migrationDriftCheck: false } }),
      cleanState({ hasMigrations: true }),
    );
    expect(findings.map((f) => f.rule)).toEqual(["migration-drift"]);
    expect(findings[0]?.message).toMatch(/plan job/);
  });

  test("reports seed-validate when seed plugin was added", () => {
    const findings = findTargetDrift(
      baseTarget({ inputs: { ...baseTarget().inputs, seedValidate: false } }),
      cleanState({ hasSeeds: true }),
    );
    expect(findings.map((f) => f.rule)).toEqual(["seed-validate"]);
    expect(findings[0]?.message).toMatch(/plan job/);
  });

  test.each(["branch", "tag", "preview"] as const)(
    "reports seed when a %s target seeds but its seedPlugin settings no longer allow it",
    (kind) => {
      const findings = findTargetDrift(
        baseTarget({ kind, inputs: { ...baseTarget().inputs, seed: { datasets: [] } } }),
        cleanState({ seedProblem: "--seed needs the machineUserName option of seedPlugin." }),
      );
      expect(findings.map((f) => f.rule)).toEqual(["seed"]);
      expect(findings[0]?.message).toContain("--seed needs the machineUserName option");
      expect(findings[0]?.message).toContain("tailor-seed");
    },
  );

  test("does not report seed while the seedPlugin settings still allow it", () => {
    const findings = findTargetDrift(
      baseTarget({ inputs: { ...baseTarget().inputs, seed: { datasets: [] } } }),
      cleanState(),
    );
    expect(findings).toEqual([]);
  });

  describe("multi-directory targets", () => {
    const multiTarget = baseTarget({
      inputs: {
        ...baseTarget().inputs,
        apps: [
          { dir: "apps/erp/backend", migrationDriftCheck: false, seedValidate: false },
          { dir: "apps/users/backend", migrationDriftCheck: false, seedValidate: false },
        ],
      },
    });
    const inSync = [
      { dir: "apps/erp/backend", configExists: true, hasMigrations: false, hasSeeds: false },
      { dir: "apps/users/backend", configExists: true, hasMigrations: false, hasSeeds: false },
    ];

    test("reports no findings when every app is in sync", () => {
      expect(findTargetDrift(multiTarget, cleanState({ apps: inSync }))).toEqual([]);
    });

    test("names the app directory whose config is gone", () => {
      const findings = findTargetDrift(
        multiTarget,
        cleanState({ apps: [inSync[0]!, { ...inSync[1]!, configExists: false }] }),
      );

      expect(findings.map((f) => f.rule)).toEqual(["config-dir"]);
      expect(findings[0]?.message).toMatch(/"apps\/users\/backend"/);
    });

    test("reports migration and seed changes per app directory", () => {
      const findings = findTargetDrift(
        multiTarget,
        cleanState({
          apps: [
            { ...inSync[0]!, hasMigrations: true },
            { ...inSync[1]!, hasSeeds: true },
          ],
        }),
      );

      expect(findings.map((f) => [f.rule, /apps\/(\w+)/.exec(f.message)?.[1]])).toEqual([
        ["migration-drift", "erp"],
        ["seed-validate", "users"],
      ]);
    });

    test("reports the app whose owned TailorDB namespaces changed for ERD preview", () => {
      const erdTarget = baseTarget({
        inputs: {
          ...baseTarget().inputs,
          erdPreview: true,
          erdNamespaces: ["erp", "users"],
          apps: [
            { dir: "apps/erp/backend", erdNamespaces: ["erp"] },
            { dir: "apps/users/backend", erdNamespaces: ["users"] },
          ],
        },
      });

      const findings = findTargetDrift(
        erdTarget,
        cleanState({
          apps: [
            { dir: "apps/erp/backend", configExists: true, erdNamespaces: ["erp"] },
            { dir: "apps/users/backend", configExists: true, erdNamespaces: ["users", "audit"] },
          ],
        }),
      );

      expect(findings.map((f) => f.rule)).toEqual(["erd-namespaces"]);
      expect(findings[0]?.message).toMatch(/"apps\/users\/backend"/);
    });
  });
});

describe("findTargetDrift of a preview target with a cleanup workflow", () => {
  const cleanup = {
    file: ".github/workflows/tailor-my-app-preview-cleanup.yml",
    templateVersion: TEMPLATE_VERSION - 1,
    generatedIds: [],
    contentHash: "sha256:def",
  };
  const target = baseTarget({
    kind: "preview",
    file: ".github/workflows/tailor-my-app-preview.yml",
    templateVersion: TEMPLATE_VERSION - 1,
    cleanup,
  });
  const state = cleanState({
    cleanup: {
      fileExists: true,
      currentHash: "sha256:def",
      reservedIds: [],
      templateVersion: TEMPLATE_VERSION,
    },
  });

  test("asks once to update both workflows to a newer template", () => {
    expect(findTargetDrift(target, state).map((finding) => finding.rule)).toEqual([
      "template-version",
    ]);
  });
});

describe("findAutofixDrift", () => {
  const autofix = (overrides: Partial<LockAutofix> = {}): LockAutofix => ({
    ...autofixLockEntry("github-token", { dirs: ["apps/erp", "apps/users"] }),
    ...overrides,
  });
  const state = (overrides: Partial<AutofixState> = {}): AutofixState => ({
    fileExists: true,
    currentHash: autofix().contentHash,
    reservedIds: [],
    templateVersion: TEMPLATE_VERSION,
    dirsWithoutConfig: [],
    ...overrides,
  });

  test.each<[string, Partial<LockAutofix>, Partial<AutofixState>, string[]]>([
    ["no findings when in sync", {}, {}, []],
    ["reports a missing file", {}, { fileExists: false, currentHash: null }, ["missing-file"]],
    ["reports a hand edit", {}, { currentHash: "managed-v1:sha256:edited" }, ["hand-edit"]],
    ["reports a reserved id", {}, { reservedIds: ["tailor-autofix/tailor-mine"] }, ["reserved-id"]],
    [
      "reports an outdated template version",
      { templateVersion: TEMPLATE_VERSION - 1 },
      {},
      ["template-version"],
    ],
    [
      "reports each app directory that lost its config",
      {},
      { dirsWithoutConfig: ["apps/erp", "apps/users"] },
      ["config-dir", "config-dir"],
    ],
  ])("%s", (_name, entry, current, rules) => {
    const findings = findAutofixDrift(autofix(entry), state(current));
    expect(findings.map((finding) => finding.rule)).toEqual(rules);
    expect(findings.every((finding) => finding.target === "autofix")).toBe(true);
  });

  test("names the app directory that lost its config", () => {
    const [finding] = findAutofixDrift(autofix(), state({ dirsWithoutConfig: ["apps/erp"] }));
    expect(finding?.message).toMatch(/tailor\.config\.ts not found under "apps\/erp"/);
  });
});

describe("resolveWithinRoot", () => {
  let dir: string;

  aroundEach(async (runTest) => {
    using tmp = tempDir("rwr-");
    dir = tmp.dir;
    await runTest();
  });

  test("returns the joined path for a normal relative path", () => {
    expect(resolveWithinRoot(dir, "a/b.yml")).toBe(path.join(dir, "a/b.yml"));
  });

  test("rejects an absolute path", () => {
    expect(resolveWithinRoot(dir, "/etc/passwd")).toBeNull();
  });

  test("rejects a `..` traversal", () => {
    expect(resolveWithinRoot(dir, "../escape.yml")).toBeNull();
  });

  test("rejects a symlink that escapes the repo root", () => {
    const outside = path.join(tempDirForTest("outside-"), "secret");
    fs.writeFileSync(outside, "secret\n");
    fs.symlinkSync(outside, path.join(dir, "link.yml"));
    expect(resolveWithinRoot(dir, "link.yml")).toBeNull();
  });

  test("allows a symlink that stays within the repo root", () => {
    fs.writeFileSync(path.join(dir, "real.yml"), "ok\n");
    fs.symlinkSync(path.join(dir, "real.yml"), path.join(dir, "inside.yml"));
    expect(resolveWithinRoot(dir, "inside.yml")).toBe(path.join(dir, "inside.yml"));
  });
});

describe("checkGitHub (integration)", () => {
  let testDir: string;

  const setupOptions = (overrides: Partial<BranchSetupOptions> = {}): BranchSetupOptions => ({
    kind: "branch",
    erdPreview: false,
    dir: ".",
    force: false,
    outputDir: testDir,
    branch: "main",
    gitRunner: () => "origin/main",
    loadConfigName: async () => "my-app",
    loadConfigId: async () => undefined,
    ...overrides,
  });

  aroundEach(async (runTest) => {
    using tmp = tempDir("setup-gh-check-");
    testDir = tmp.dir;
    fs.writeFileSync(path.join(testDir, "pnpm-lock.yaml"), "");
    fs.writeFileSync(
      path.join(testDir, "tailor.config.ts"),
      `import { defineConfig } from "@tailor-platform/sdk";\nexport default defineConfig({ name: "my-app" });\n`,
      "utf-8",
    );
    await runTest();
  });

  const wfPath = (): string => path.join(testDir, ".github/workflows/tailor-my-app.yml");
  const editManagedPart = (): void => {
    const content = fs.readFileSync(wfPath(), "utf-8");
    fs.writeFileSync(wfPath(), content.replace('branches: ["main"]', 'branches: ["dev"]'));
  };

  const lockTarget = (file: string): LockTarget => ({
    kind: "branch",
    workspaceName: "my-app",
    file,
    templateVersion: TEMPLATE_VERSION,
    inputs: {
      branch: "main",
      tagPattern: null,
      environment: "my-app",
      dir: ".",
      packageManager: "pnpm",
      erdPreview: false,
    },
    generatedIds: [],
    contentHash: "sha256:abc",
  });

  const writeFiles = (...files: string[]): void => {
    for (const file of files) {
      fs.mkdirSync(path.dirname(path.join(testDir, file)), { recursive: true });
      fs.writeFileSync(path.join(testDir, file), "name: legacy\n");
    }
  };
  const writeLegacyLock = (content: string): void => {
    fs.mkdirSync(path.join(testDir, ".github"), { recursive: true });
    fs.writeFileSync(path.join(testDir, ".github/tailor-sdk.lock"), content);
  };

  describe("in CI (isCI: true)", () => {
    let checkGitHub: typeof CheckGitHub;
    let logger: typeof Logger;

    aroundAll(async (runSuite) => {
      vi.resetModules();
      vi.doMock("std-env", () => ({ isCI: true }));
      ({ checkGitHub } = await import("./check"));
      ({ logger } = await import("@tailor-platform/sdk/cli"));
      await runSuite();
      vi.doUnmock("std-env");
      vi.resetModules();
    });

    const check = (gitRunner: () => string = () => "origin/main") =>
      checkGitHub({ outputDir: testDir, gitRunner });

    test("passes for a freshly generated target", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      await expect(check()).resolves.toBeUndefined();
    });

    test("passes for a freshly generated multi-directory target with no config at the repository root", async () => {
      const dirs = ["apps/erp/backend", "apps/users/backend"];
      for (const dir of dirs) {
        fs.mkdirSync(path.join(testDir, dir), { recursive: true });
        fs.copyFileSync(
          path.join(testDir, "tailor.config.ts"),
          path.join(testDir, dir, "tailor.config.ts"),
        );
      }
      fs.rmSync(path.join(testDir, "tailor.config.ts"));
      fs.writeFileSync(
        path.join(testDir, "package.json"),
        JSON.stringify({ private: true, devDependencies: { "@tailor-platform/sdk": "1.0.0" } }),
      );
      const noPlugins = { loadHasMigrations: async () => false, loadHasSeeds: async () => false };
      await setupTarget(setupOptions({ workspaceName: "my-app", dir: dirs, ...noPlugins }));

      await expect(
        checkGitHub({ outputDir: testDir, gitRunner: () => "origin/main", ...noPlugins }),
      ).resolves.toBeUndefined();
    });

    test("does not load an unrelated config at the repository root for a multi-directory target", async () => {
      const dirs = ["apps/erp/backend", "apps/users/backend"];
      for (const dir of dirs) {
        fs.mkdirSync(path.join(testDir, dir), { recursive: true });
        fs.copyFileSync(
          path.join(testDir, "tailor.config.ts"),
          path.join(testDir, dir, "tailor.config.ts"),
        );
      }
      fs.writeFileSync(
        path.join(testDir, "package.json"),
        JSON.stringify({ private: true, devDependencies: { "@tailor-platform/sdk": "1.0.0" } }),
      );
      const appsOnly = async (configPath: string) => {
        if (!configPath.includes("/apps/")) throw new Error(`loaded ${configPath}`);
        return false;
      };
      const loadErdNamespaces = async (configPath: string) => {
        if (!configPath.includes("/apps/")) throw new Error(`loaded ${configPath}`);
        return configPath.includes("/erp/") ? ["erp"] : ["users"];
      };
      const loaders = { loadHasMigrations: appsOnly, loadHasSeeds: appsOnly, loadErdNamespaces };
      await setupTarget(
        setupOptions({ workspaceName: "my-app", dir: dirs, erdPreview: true, ...loaders }),
      );

      await expect(
        checkGitHub({ outputDir: testDir, gitRunner: () => "origin/main", ...loaders }),
      ).resolves.toBeUndefined();
    });

    test("passes with a user job in the result job's needs, which regeneration keeps", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      const generated = fs.readFileSync(wfPath(), "utf-8");
      const withUserJob = generated
        .replace(
          "      - tailor-deploy\n    if: always()",
          "      - tailor-deploy\n      - e2e\n    if: always()",
        )
        .replace(
          "  tailor-result:\n",
          "  e2e:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo e2e\n\n  tailor-result:\n",
        );
      expect(withUserJob).not.toBe(generated);
      fs.writeFileSync(wfPath(), withUserJob);
      await expect(check()).resolves.toBeUndefined();

      await setupTarget(setupOptions({ workspaceName: "my-app", restrictDispatch: true }));

      const regenerated = fs.readFileSync(wfPath(), "utf-8");
      expect(regenerated).not.toBe(withUserJob);
      expect(regenerated).toContain("      - tailor-deploy\n      - e2e\n    if: always()");
      await expect(check()).resolves.toBeUndefined();
    });

    test("reports a missing seed data directory without datasets", async () => {
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const dataDir = path.join(testDir, "seed/data");
      fs.mkdirSync(dataDir, { recursive: true });
      const loadSeedSettings = async () => ({ machineUserName: "admin", datasets: {}, dataDir });
      await setupTarget(
        setupOptions({ workspaceName: "my-app", seed: { datasets: [] }, loadSeedSettings }),
      );
      await expect(
        checkGitHub({ outputDir: testDir, gitRunner: () => "origin/main", loadSeedSettings }),
      ).resolves.toBeUndefined();
      fs.rmdirSync(dataDir);

      await expect(
        checkGitHub({ outputDir: testDir, gitRunner: () => "origin/main", loadSeedSettings }),
      ).rejects.toThrow("Detected 1 drift finding(s)");
      expect(warnSpy.mock.calls.map(([message]) => String(message))).toContainEqual(
        expect.stringContaining("Seed data directory not found:"),
      );
    });

    test("reports a missing seed data directory of the migration test job", async () => {
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      const dataDir = path.join(testDir, "seed/data");
      fs.mkdirSync(dataDir, { recursive: true });
      const loaders = {
        loadHasMigrations: async () => true,
        loadSeedSettings: async () => ({ datasets: {}, dataDir }),
      };
      await setupTarget(
        setupOptions({
          workspaceName: "my-app",
          migrationTest: true,
          migrationTestData: "seed",
          ...loaders,
        }),
      );
      const check = () =>
        checkGitHub({ outputDir: testDir, gitRunner: () => "origin/main", ...loaders });
      await expect(check()).resolves.toBeUndefined();
      fs.rmdirSync(dataDir);

      await expect(check()).rejects.toThrow("Detected 1 drift finding(s)");
      expect(warnSpy.mock.calls.map(([message]) => String(message))).toContainEqual(
        expect.stringMatching(/Seed data directory not found: .+tailor-migration-test/),
      );
    });

    test("reports a seeding preview target whose config dropped seedPlugin", async () => {
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      fs.mkdirSync(path.join(testDir, "seed/data"), { recursive: true });
      await setupTarget({
        kind: "preview",
        workspaceName: "my-app",
        region: "us-west",
        dir: ".",
        force: false,
        outputDir: testDir,
        gitRunner: () => "origin/main",
        loadConfigName: async () => "my-app",
        loadConfigId: async () => undefined,
        seed: { datasets: [] },
        loadSeedSettings: async () => ({
          machineUserName: "admin",
          datasets: {},
          dataDir: path.join(testDir, "seed/data"),
        }),
      });

      await expect(
        checkGitHub({
          outputDir: testDir,
          gitRunner: () => "origin/main",
          loadSeedSettings: async () => null,
        }),
      ).rejects.toThrow("Detected 1 drift finding(s)");
      expect(warnSpy.mock.calls.map(([message]) => String(message))).toContainEqual(
        expect.stringContaining("(ignore key: seed)"),
      );
    });

    test("passes after --force regeneration following a hand edit", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      editManagedPart();
      // --force should overwrite edits and update the lock's contentHash
      await setupTarget(setupOptions({ workspaceName: "my-app", force: true }));
      await expect(check()).resolves.toBeUndefined();
    });

    test("does not emit a drift result marker for an operational error", async () => {
      using logSpy = vi.spyOn(logger, "log").mockImplementation(() => {});

      await expect(checkGitHub({ outputDir: testDir })).rejects.toThrow(/No managed workflows/);

      expect(
        logSpy.mock.calls.some(([message]) =>
          message.startsWith("TAILOR_SETUP_CHECK_DRIFT_COUNT="),
        ),
      ).toBe(false);
    });

    test("does not report comments or the user's own jobs and steps", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      const content = fs.readFileSync(wfPath(), "utf-8");
      fs.writeFileSync(
        wfPath(),
        content
          .replace(
            "      - id: tailor-apply\n",
            "      - run: echo mine\n      - id: tailor-apply\n",
          )
          .concat(
            "# note\n  mine:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo hi\n",
          ),
      );
      await expect(check()).resolves.toBeUndefined();
    });

    test("names a user step that uses the reserved tailor- prefix", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      const content = fs.readFileSync(wfPath(), "utf-8");
      fs.writeFileSync(
        wfPath(),
        content.replace(
          "      - id: tailor-apply\n",
          "      - id: tailor-build-frontend\n        run: echo build\n      - id: tailor-apply\n",
        ),
      );
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      await expect(check()).rejects.toThrow(/1 drift finding/);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(
          /"tailor-deploy\/tailor-build-frontend" uses the tailor- prefix.*Rename it \(e\.g\. "build-frontend"\).*reserved-id/,
        ),
      );
    });

    test("reports a user tailor- step in a legacy entry", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      const generated = fs.readFileSync(wfPath(), "utf-8");
      fs.writeFileSync(
        wfPath(),
        generated.replace(
          "      - id: tailor-apply\n",
          "      - id: tailor-build-frontend\n        run: echo build\n      - id: tailor-apply\n",
        ),
      );
      const lockFile = path.join(testDir, ".github/tailor.lock");
      const lock = JSON.parse(fs.readFileSync(lockFile, "utf-8")) as {
        targets: Array<{ contentHash: string }>;
      };
      for (const target of lock.targets) target.contentHash = hashContent(generated);
      fs.writeFileSync(lockFile, JSON.stringify(lock));
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      await expect(check()).rejects.toThrow(/drift/);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(/"tailor-deploy\/tailor-build-frontend" uses the tailor- prefix/),
      );
    });

    test("reports a workflow file that is not valid YAML", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      fs.appendFileSync(wfPath(), "jobs: [\n");
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      await expect(check()).rejects.toThrow(/drift/);
      expect(warnSpy).toHaveBeenCalledWith(expect.stringMatching(/not valid YAML.*hand-edit/));
    });

    test("detects a hand-edited workflow file", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      editManagedPart();
      await expect(check()).rejects.toThrow(/drift/);
    });

    test("names the managed parts a hand edit changed", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      editManagedPart();
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      await expect(check()).rejects.toThrow(/drift/);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringMatching(/edited by hand: "on"\. Revert them.*hand-edit/),
      );
    });

    test("points the drift summary at `tailor setup update`", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      editManagedPart();
      using _warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      await expect(check()).rejects.toThrow(/Run `tailor setup update` to regenerate/);
    });

    test("emits the drift count marker after every finding", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      editManagedPart();
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
      using logSpy = vi.spyOn(logger, "log").mockImplementation(() => {});

      await expect(check()).rejects.toThrow(/drift/);

      expect(logSpy).toHaveBeenCalledWith("TAILOR_SETUP_CHECK_DRIFT_COUNT=1");
      const findingIndex = warnSpy.mock.calls.findIndex(([message]) =>
        message.includes("ignore key:"),
      );
      const markerIndex = logSpy.mock.calls.findIndex(
        ([message]) => message === "TAILOR_SETUP_CHECK_DRIFT_COUNT=1",
      );
      const findingOrder = warnSpy.mock.invocationCallOrder[findingIndex];
      const markerOrder = logSpy.mock.invocationCallOrder[markerIndex];
      if (findingOrder === undefined || markerOrder === undefined) {
        throw new Error("Expected both the drift finding and result marker to be logged.");
      }
      expect(markerOrder).toBeGreaterThan(findingOrder);
    });

    test("detects a default-branch change for auto-detected branch", async () => {
      await setupTarget(
        setupOptions({
          workspaceName: "my-app",
          branch: undefined,
          gitRunner: () => "origin/main",
        }),
      );
      await expect(check(() => "origin/develop")).rejects.toThrow(/drift/);
    });

    test("skips default-branch drift when branch was explicitly set", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app", branch: "staging" }));
      await expect(check()).resolves.toBeUndefined();
    });

    test("detects a missing config under the recorded dir", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      fs.rmSync(path.join(testDir, "tailor.config.ts"));
      await expect(check()).rejects.toThrow(/drift/);
    });

    test("detects ERD preview namespace drift", async () => {
      await setupTarget(
        setupOptions({
          workspaceName: "my-app",
          erdPreview: true,
          loadErdNamespaces: async () => ["tailordb"],
        }),
      );
      await expect(
        checkGitHub({
          outputDir: testDir,
          gitRunner: () => "origin/main",
          loadErdNamespaces: async () => ["tailordb", "analyticsdb"],
        }),
      ).rejects.toThrow(/drift/);
    });

    test("reports drift instead of reading outside the repo on a traversing lock path", async () => {
      writeLock(testDir, { version: LOCK_VERSION, targets: [lockTarget("../escape.yml")] });
      await expect(check()).rejects.toThrow(/drift/);
    });

    test("does not crash when the recorded file path is a directory", async () => {
      const file = ".github/workflows/tailor-my-app.yml";
      writeLock(testDir, { version: LOCK_VERSION, targets: [lockTarget(file)] });
      fs.mkdirSync(path.join(testDir, file), { recursive: true });
      await expect(check()).rejects.toThrow(/drift/);
    });

    test("reports the files only a leftover .github/tailor-sdk.lock records", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      const preview = ".github/workflows/tailor-my-app-preview.yml";
      const action = ".github/actions/tailor-my-app/action.yml";
      writeFiles(preview, action);
      writeLegacyLock(
        JSON.stringify({
          version: 1,
          targets: [
            { kind: "branch", file: ".github/workflows/tailor-my-app.yml" },
            { kind: "preview", file: preview },
            { kind: "branch", file: ".github/workflows/tailor-gone.yml" },
            { kind: "branch", file: path.join(testDir, "tailor.config.ts") },
            null,
            { kind: "action", file: action },
            { kind: "preview", file: preview },
          ],
        }),
      );
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

      await expect(check()).rejects.toThrow(/1 drift finding/);

      expect(warnSpy).toHaveBeenCalledWith(
        "[.github/tailor-sdk.lock] Left by an older setup, with files it generated that " +
          `.github/tailor.lock does not track: ${preview}, ${action}. ` +
          `Remove them with \`git rm .github/tailor-sdk.lock ${preview} ${action}\`. ` +
          "(ignore key: legacy-lock)",
      );
    });

    test("reports a leftover .github/tailor-sdk.lock alone when .github/tailor.lock tracks its files", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      writeLegacyLock(
        JSON.stringify({
          version: 1,
          targets: [{ kind: "branch", file: ".github/workflows/tailor-my-app.yml" }],
        }),
      );
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

      await expect(check()).rejects.toThrow(/1 drift finding/);

      expect(warnSpy).toHaveBeenCalledWith(
        "[.github/tailor-sdk.lock] Left by an older setup. " +
          "Remove it with `git rm .github/tailor-sdk.lock`. (ignore key: legacy-lock)",
      );
    });

    test.each<[string, () => void]>([
      ["is not valid JSON", () => writeLegacyLock("{")],
      ["has no targets array", () => writeLegacyLock('{"version":1}')],
      [
        "is a directory",
        () => fs.mkdirSync(path.join(testDir, ".github/tailor-sdk.lock"), { recursive: true }),
      ],
    ])(
      "reports a leftover .github/tailor-sdk.lock that %s without listing its files",
      async (_, writeLock) => {
        await setupTarget(setupOptions({ workspaceName: "my-app" }));
        writeLock();
        using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

        await expect(check()).rejects.toThrow(/1 drift finding/);

        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringMatching(
            /^\[\.github\/tailor-sdk\.lock\] .*cannot be read.*`git rm \.github\/tailor-sdk\.lock`.*\(ignore key: legacy-lock\)$/,
          ),
        );
      },
    );
  });

  describe("outside CI (isCI: false)", () => {
    let checkGitHub: typeof CheckGitHub;
    let logger: typeof Logger;

    aroundAll(async (runSuite) => {
      vi.resetModules();
      vi.doMock("std-env", () => ({ isCI: false }));
      ({ checkGitHub } = await import("./check"));
      ({ logger } = await import("@tailor-platform/sdk/cli"));
      await runSuite();
      vi.doUnmock("std-env");
      vi.resetModules();
    });

    test("errors when no lock exists", async () => {
      await expect(checkGitHub({ outputDir: testDir })).rejects.toThrow(/No managed workflows/);
    });

    test("keeps a managed autofix workflow out of legacy lock removal suggestions", async () => {
      await setupAutofix(autofixSetupOptions(testDir));
      writeLegacyLock(JSON.stringify({ version: 1, targets: [{ file: AUTOFIX_WORKFLOW_FILE }] }));
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

      await expect(
        checkGitHub({ outputDir: testDir, gitRunner: () => "origin/main" }),
      ).rejects.toThrow(/1 drift finding/);

      expect(warnSpy).toHaveBeenCalledWith(
        "[.github/tailor-sdk.lock] Left by an older setup. " +
          "Remove it with `git rm .github/tailor-sdk.lock`. (ignore key: legacy-lock)",
      );
    });

    test("audits the autofix workflow, even when the lock records no target", async () => {
      await setupAutofix(autofixSetupOptions(testDir));
      using successSpy = vi.spyOn(logger, "success").mockImplementation(() => {});
      using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

      await checkGitHub({ outputDir: testDir, gitRunner: () => "origin/main" });
      expect(successSpy).toHaveBeenCalledWith("No drift detected across 1 workflow(s).");

      const file = path.join(testDir, AUTOFIX_WORKFLOW_FILE);
      fs.writeFileSync(
        file,
        fs
          .readFileSync(file, "utf-8")
          .replace("cancel-in-progress: true", "cancel-in-progress: false"),
      );
      fs.rmSync(path.join(testDir, "tailor.config.ts"));
      await expect(
        checkGitHub({ outputDir: testDir, gitRunner: () => "origin/main" }),
      ).rejects.toThrow(/Detected 2 drift finding\(s\) across 1 workflow\(s\)/);
      expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
        expect.stringMatching(/^\[autofix\] .*tailor-autofix\.yml.*\(ignore key: hand-edit\)$/),
        expect.stringMatching(/^\[autofix\] tailor\.config\.ts not found under "\."/),
      ]);
    });

    test("does not emit the drift count marker outside CI", async () => {
      await setupTarget({
        kind: "preview",
        workspaceName: "my-app",
        region: "us-west",
        dir: ".",
        force: false,
        outputDir: testDir,
        gitRunner: () => "origin/main",
        loadConfigName: async () => "my-app",
        loadConfigId: async () => undefined,
      });
      const previewPath = path.join(testDir, ".github/workflows/tailor-my-app-preview.yml");
      const preview = fs.readFileSync(previewPath, "utf-8");
      fs.writeFileSync(previewPath, preview.replace('region: "us-west"', 'region: "eu-west"'));
      using logSpy = vi.spyOn(logger, "log").mockImplementation(() => {});

      await expect(
        checkGitHub({ outputDir: testDir, gitRunner: () => "origin/main" }),
      ).rejects.toThrow(/drift/);

      expect(
        logSpy.mock.calls.some(([message]) =>
          message.startsWith("TAILOR_SETUP_CHECK_DRIFT_COUNT="),
        ),
      ).toBe(false);
    });

    describe("the cleanup workflow of a preview target", () => {
      const cleanupPath = () =>
        path.join(testDir, ".github/workflows/tailor-my-app-preview-cleanup.yml");
      const generatePreview = () =>
        setupTarget({
          kind: "preview",
          workspaceName: "my-app",
          region: "us-west",
          dir: ".",
          force: false,
          outputDir: testDir,
          gitRunner: () => "origin/main",
          loadConfigName: async () => "my-app",
          loadConfigId: async () => undefined,
        });

      test("reports a hand edit to it under the preview target", async () => {
        await generatePreview();
        const content = fs.readFileSync(cleanupPath(), "utf-8");
        fs.writeFileSync(
          cleanupPath(),
          content.replace("types: [closed]", "types: [closed, opened]"),
        );
        using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

        await expect(
          checkGitHub({ outputDir: testDir, gitRunner: () => "origin/main" }),
        ).rejects.toThrow(/Detected 1 drift finding\(s\) across 2 workflow\(s\)/);
        expect(warnSpy.mock.calls.map(([message]) => message)).toEqual([
          expect.stringMatching(
            /^\[preview my-app\] .*tailor-my-app-preview-cleanup\.yml.*\(ignore key: hand-edit\)$/,
          ),
        ]);
      });

      test("reports it missing", async () => {
        await generatePreview();
        fs.rmSync(cleanupPath());
        using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

        await expect(
          checkGitHub({ outputDir: testDir, gitRunner: () => "origin/main" }),
        ).rejects.toThrow(/Detected 1 drift finding/);
        expect(warnSpy).toHaveBeenCalledWith(
          "[preview my-app] .github/workflows/tailor-my-app-preview-cleanup.yml is missing or " +
            "unreadable. Re-run setup to restore it. (ignore key: missing-file)",
        );
      });
    });

    test("does not require TAILOR_PLATFORM_WORKSPACE_ID in the local shell", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      const saved = process.env["TAILOR_PLATFORM_WORKSPACE_ID"];
      delete process.env["TAILOR_PLATFORM_WORKSPACE_ID"];
      try {
        await expect(
          checkGitHub({ outputDir: testDir, gitRunner: () => "origin/main" }),
        ).resolves.toBeUndefined();
      } finally {
        if (saved !== undefined) process.env["TAILOR_PLATFORM_WORKSPACE_ID"] = saved;
      }
    });

    test("does not check the Slack settings in the local shell", async () => {
      await setupTarget(setupOptions({ workspaceName: "my-app" }));
      const saved = process.env["TAILOR_SLACK_BOT_TOKEN"];
      process.env["TAILOR_SLACK_BOT_TOKEN"] = "xoxb-local";
      try {
        await expect(
          checkGitHub({ outputDir: testDir, gitRunner: () => "origin/main" }),
        ).resolves.toBeUndefined();
      } finally {
        if (saved === undefined) delete process.env["TAILOR_SLACK_BOT_TOKEN"];
        else process.env["TAILOR_SLACK_BOT_TOKEN"] = saved;
      }
    });
  });
});
