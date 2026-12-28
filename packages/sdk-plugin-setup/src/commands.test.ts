import { defineCommand, logger, runCommand } from "@tailor-platform/sdk/cli";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { printAutofixNextSteps, setupAutofix } from "./autofix";
import { checkGitHub } from "./check";
import { setupSubCommands } from "./commands";
import { setupEnv } from "./env";
import { checkEnv } from "./env-check";
import { printTargetNextSteps, setupTarget } from "./generate";
import { setupUpdate } from "./update";

vi.mock("./generate", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./generate")>()),
  setupTarget: vi.fn(),
  printTargetNextSteps: vi.fn(),
}));

vi.mock("./autofix", () => ({ setupAutofix: vi.fn(), printAutofixNextSteps: vi.fn() }));
vi.mock("./check", () => ({ checkGitHub: vi.fn() }));
vi.mock("./env", () => ({ setupEnv: vi.fn() }));
vi.mock("./env-check", () => ({ checkEnv: vi.fn() }));
vi.mock("./delete", () => ({ setupDelete: vi.fn() }));
vi.mock("./renovate", () => ({ setupRenovate: vi.fn() }));
vi.mock("./update", () => ({ setupUpdate: vi.fn() }));

const setupCommand = defineCommand({
  name: "tailor-setup",
  description: "Set up repository automation for your project. (beta)",
  subCommands: setupSubCommands,
});

describe("setup ci subcommand nesting", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("ci branch dispatches to setupTarget with kind branch", async () => {
    const result = await runCommand(setupCommand, ["ci", "branch", "--target", "release"]);

    expect(result.success).toBe(true);
    expect(setupTarget).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "branch", branch: "release" }),
    );
  });

  test("ci branch passes --ghes to setupTarget", async () => {
    const result = await runCommand(setupCommand, ["ci", "branch", "--erd-preview", "--ghes"]);

    expect(result.success).toBe(true);
    expect(setupTarget).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "branch", erdPreview: true, ghes: true }),
    );
  });

  test("ci branch passes --pr-artifacts to setupTarget", async () => {
    const result = await runCommand(setupCommand, [
      "ci",
      "branch",
      "--erd-preview",
      "--pr-artifacts",
    ]);

    expect(result.success).toBe(true);
    expect(setupTarget).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "branch", erdPreview: true, prArtifacts: true }),
    );
  });

  test("ci branch passes --architecture-preview to setupTarget", async () => {
    const result = await runCommand(setupCommand, ["ci", "branch", "--architecture-preview"]);

    expect(result.success).toBe(true);
    expect(setupTarget).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "branch", architecturePreview: true }),
    );
  });

  test("ci branch passes the migration test options to setupTarget", async () => {
    const result = await runCommand(setupCommand, [
      "ci",
      "branch",
      "--migration-test",
      "--migration-test-label",
      "run-migration-test",
      "--migration-test-environment",
      "prod-source",
      "--migration-test-data",
      "seed",
    ]);

    expect(result.success).toBe(true);
    expect(setupTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "branch",
        migrationTest: true,
        migrationTestLabel: "run-migration-test",
        migrationTestEnvironment: "prod-source",
        migrationTestData: "seed",
      }),
    );
  });

  test("ci branch leaves the migration test options unset by default", async () => {
    await runCommand(setupCommand, ["ci", "branch"]);

    expect(setupTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        migrationTest: false,
        migrationTestLabel: undefined,
        migrationTestEnvironment: undefined,
        migrationTestData: undefined,
      }),
    );
  });

  test.each([
    [[], false],
    [["--split-plan-environment"], true],
  ] as const)("ci branch %j passes splitPlanEnvironment %s", async (flags, expected) => {
    const result = await runCommand(setupCommand, ["ci", "branch", ...flags]);

    expect(result.success).toBe(true);
    expect(setupTarget).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "branch", splitPlanEnvironment: expected }),
    );
  });

  test("ci branch rejects the removed --branch alias", async () => {
    const result = await runCommand(setupCommand, ["ci", "branch", "--branch", "release"]);

    expect(result.success).toBe(false);
    expect(result.success ? "" : String(result.error)).toContain("Unknown flags: branch");
    expect(setupTarget).not.toHaveBeenCalled();
  });

  test("ci tag dispatches to setupTarget with kind tag", async () => {
    const result = await runCommand(setupCommand, ["ci", "tag", "--branch", "main"]);

    expect(result.success).toBe(true);
    expect(setupTarget).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "tag", branch: "main" }),
    );
  });

  test("ci preview dispatches to setupTarget with kind preview", async () => {
    const result = await runCommand(setupCommand, [
      "ci",
      "preview",
      "--region",
      "us-west",
      "--pr-artifacts",
    ]);

    expect(result.success).toBe(true);
    expect(setupTarget).toHaveBeenCalledWith(
      expect.objectContaining({ kind: "preview", region: "us-west", prArtifacts: true }),
    );
  });

  test.each([
    [[], undefined],
    [["--require", "ready"], "ready"],
    [["--require=label"], "label"],
  ] as const)("ci preview %j requires %s", async (flags, expected) => {
    const result = await runCommand(setupCommand, [
      "ci",
      "preview",
      "--region",
      "us-west",
      ...flags,
    ]);

    expect(result.success).toBe(true);
    expect(setupTarget).toHaveBeenCalledWith(expect.objectContaining({ require: expected }));
  });

  test("ci preview rejects a requirement it does not know", async () => {
    const result = await runCommand(setupCommand, [
      "ci",
      "preview",
      "--region",
      "us-west",
      "--require",
      "approved",
    ]);

    expect(result.success).toBe(false);
    expect(setupTarget).not.toHaveBeenCalled();
  });

  test.each(["action", "coordinate"])("ci %s is no longer a subcommand", async (subcommand) => {
    const result = await runCommand(setupCommand, ["ci", subcommand]);

    expect(result.success).toBe(false);
    expect(result.success ? "" : String(result.error)).toContain(
      `Unknown subcommand: ${subcommand}`,
    );
    expect(setupTarget).not.toHaveBeenCalled();
  });

  test("ci env prints gh commands by default", async () => {
    const result = await runCommand(setupCommand, ["ci", "env"]);

    expect(result.success).toBe(true);
    expect(setupEnv).toHaveBeenCalledWith({
      outputDir: process.cwd(),
      format: "gh",
      environments: [],
    });
  });

  test("ci env accepts --format terraform", async () => {
    const result = await runCommand(setupCommand, ["ci", "env", "--format", "terraform"]);

    expect(result.success).toBe(true);
    expect(setupEnv).toHaveBeenCalledWith({
      outputDir: process.cwd(),
      format: "terraform",
      environments: [],
    });
  });

  test.each([
    ["branch", []],
    ["tag", []],
    ["preview", ["--region", "us-west"]],
  ] as const)("ci %s passes every repeated --dir to setupTarget", async (subcommand, args) => {
    const result = await runCommand(setupCommand, [
      "ci",
      subcommand,
      ...args,
      "--name",
      "erp",
      "--dir",
      "apps/erp/backend",
      "--dir",
      "apps/users/backend",
    ]);

    expect(result.success).toBe(true);
    expect(setupTarget).toHaveBeenCalledWith(
      expect.objectContaining({ dir: ["apps/erp/backend", "apps/users/backend"] }),
    );
  });

  test.each([
    ["branch", []],
    ["preview", ["--region", "us-west"]],
  ] as const)("ci %s passes repeated --paths to setupTarget", async (subcommand, args) => {
    const result = await runCommand(setupCommand, [
      "ci",
      subcommand,
      ...args,
      "--dir",
      "apps/erp/backend",
      "--paths",
      "apps/erp/frontend/**",
      "--paths",
      "modules/**",
    ]);

    expect(result.success).toBe(true);
    expect(setupTarget).toHaveBeenCalledWith(
      expect.objectContaining({ extraPaths: ["apps/erp/frontend/**", "modules/**"] }),
    );
  });

  test.each([
    ["branch", []],
    ["tag", []],
    ["preview", ["--region", "us-west"]],
  ] as const)(
    "ci %s turns --seed and --seed-dataset into the seed option",
    async (subcommand, args) => {
      await runCommand(setupCommand, ["ci", subcommand, ...args]);
      await runCommand(setupCommand, ["ci", subcommand, ...args, "--seed"]);
      await runCommand(setupCommand, [
        "ci",
        subcommand,
        ...args,
        "--seed-dataset",
        "preview",
        "--seed-dataset",
        "local",
      ]);

      expect(vi.mocked(setupTarget).mock.calls.map(([options]) => options.seed)).toEqual([
        undefined,
        { datasets: [] },
        { datasets: ["preview", "local"] },
      ]);
    },
  );

  test.each([
    ["branch", []],
    ["tag", []],
    ["preview", ["--region", "us-west"]],
  ] as const)("ci %s passes --package-manager to setupTarget", async (subcommand, args) => {
    const result = await runCommand(setupCommand, [
      "ci",
      subcommand,
      ...args,
      "--package-manager",
      "pnpm",
    ]);

    expect(result.success).toBe(true);
    expect(setupTarget).toHaveBeenCalledWith(expect.objectContaining({ packageManager: "pnpm" }));
  });

  test("ci branch leaves the package manager to detection without --package-manager", async () => {
    const result = await runCommand(setupCommand, ["ci", "branch"]);

    expect(result.success).toBe(true);
    expect(setupTarget).toHaveBeenCalledWith(
      expect.objectContaining({ packageManager: undefined }),
    );
  });

  test("ci branch rejects an unsupported --package-manager", async () => {
    const result = await runCommand(setupCommand, ["ci", "branch", "--package-manager", "cnpm"]);

    expect(result.success).toBe(false);
    const error = result.success ? "" : String(result.error);
    expect(error).toContain("package-manager");
    expect(error).not.toContain("Unknown flags");
    expect(setupTarget).not.toHaveBeenCalled();
  });

  test("ci env narrows the output with repeated --environment flags", async () => {
    const result = await runCommand(setupCommand, [
      "ci",
      "env",
      "--environment",
      "stg",
      "--environment",
      "production",
    ]);

    expect(result.success).toBe(true);
    expect(setupEnv).toHaveBeenCalledWith(
      expect.objectContaining({ environments: ["stg", "production"] }),
    );
  });

  test("ci env rejects an unknown format", async () => {
    const result = await runCommand(setupCommand, ["ci", "env", "--format", "yaml"]);

    expect(result.success).toBe(false);
    expect(setupEnv).not.toHaveBeenCalled();
  });

  test("ci env --check checks the narrowed environments instead of printing commands", async () => {
    const result = await runCommand(setupCommand, ["ci", "env", "--check", "--environment", "stg"]);

    expect(result.success).toBe(true);
    expect(checkEnv).toHaveBeenCalledWith({ outputDir: process.cwd(), environments: ["stg"] });
    expect(setupEnv).not.toHaveBeenCalled();
  });

  test("ci env rejects --check with --format terraform", async () => {
    const result = await runCommand(setupCommand, [
      "ci",
      "env",
      "--check",
      "--format",
      "terraform",
    ]);

    expect(result.success).toBe(false);
    expect(result.success ? "" : String(result.error)).toMatch(/--check.*--format terraform/);
    expect(checkEnv).not.toHaveBeenCalled();
    expect(setupEnv).not.toHaveBeenCalled();
  });

  test.each(["branch", "tag", "preview", "action", "coordinate"])(
    "rejects the former direct %s subcommand",
    async (subcommand) => {
      const result = await runCommand(setupCommand, [subcommand]);

      expect(result.success).toBe(false);
      expect(result.success ? "" : String(result.error)).toContain(
        `Unknown subcommand: ${subcommand}`,
      );
    },
  );
});

describe("next steps", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test.each([[["ci", "branch"]], [["ci", "tag"]], [["ci", "preview", "--region", "us-west"]]])(
    "setup %j prints next steps for the generated target",
    async (argv) => {
      const result = {
        kind: "branch",
        file: ".github/workflows/tailor-app.yml",
        environments: ["app"],
        configEdited: false,
      } as const;
      vi.mocked(setupTarget).mockResolvedValue(result);

      await runCommand(setupCommand, argv);

      expect(printTargetNextSteps).toHaveBeenCalledWith(result);
    },
  );
});

describe("setup check command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("dispatches without an explicit CI flag", async () => {
    const result = await runCommand(setupCommand, ["check"]);

    expect(result.success).toBe(true);
    expect(checkGitHub).toHaveBeenCalledWith({ outputDir: process.cwd() });
  });

  test("rejects the removed --ci flag", async () => {
    const result = await runCommand(setupCommand, ["check", "--ci"]);

    expect(result.success).toBe(false);
    expect(result.success ? "" : String(result.error)).toContain("Unknown flags: ci");
    expect(checkGitHub).not.toHaveBeenCalled();
  });
});

describe("setup update command", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("regenerates every target from the lock without --force by default", async () => {
    const result = await runCommand(setupCommand, ["update"]);

    expect(result.success).toBe(true);
    expect(setupUpdate).toHaveBeenCalledWith({ force: false, outputDir: process.cwd() });
  });

  test("passes --force through to every target", async () => {
    const result = await runCommand(setupCommand, ["update", "--force"]);

    expect(result.success).toBe(true);
    expect(setupUpdate).toHaveBeenCalledWith({ force: true, outputDir: process.cwd() });
  });
});

describe("setup ci autofix", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("commits with the workflow token by default, in the current directory's app, without codemods", async () => {
    const generated = { provider: "github-token", codemod: undefined } as const;
    vi.mocked(setupAutofix).mockResolvedValue(generated);
    const result = await runCommand(setupCommand, ["ci", "autofix"]);

    expect(result.success).toBe(true);
    expect(setupAutofix).toHaveBeenCalledWith({
      provider: "github-token",
      securefixServerRepository: undefined,
      codemod: undefined,
      copilotAuth: undefined,
      dir: ["."],
      packageManager: undefined,
      force: false,
      outputDir: process.cwd(),
    });
    expect(printAutofixNextSteps).toHaveBeenCalledWith(generated);
  });

  test("passes the provider, codemod mode, app directories, and package manager through", async () => {
    const result = await runCommand(setupCommand, [
      "ci",
      "autofix",
      "--provider",
      "securefix",
      "--securefix-server-repository",
      "securefix-server",
      "--codemod",
      "deterministic",
      "--dir",
      "apps/erp",
      "-d",
      "apps/users",
      "--package-manager",
      "yarn",
      "--force",
    ]);

    expect(result.success).toBe(true);
    expect(setupAutofix).toHaveBeenCalledWith({
      provider: "securefix",
      securefixServerRepository: "securefix-server",
      codemod: "deterministic",
      copilotAuth: undefined,
      dir: ["apps/erp", "apps/users"],
      packageManager: "yarn",
      force: true,
      outputDir: process.cwd(),
    });
  });

  test("passes an agent and its Copilot auth through", async () => {
    const result = await runCommand(setupCommand, [
      "ci",
      "autofix",
      "--codemod",
      "copilot",
      "--copilot-auth",
      "github-token",
    ]);

    expect(result.success).toBe(true);
    expect(setupAutofix).toHaveBeenCalledWith(
      expect.objectContaining({ codemod: "copilot", copilotAuth: "github-token" }),
    );
  });

  test.each([
    ["--provider", "bot"],
    ["--codemod", "gemini"],
    ["--codemod", "off"],
    ["--copilot-auth", "oauth"],
  ])("rejects %s %s", async (flag, value) => {
    const result = await runCommand(setupCommand, ["ci", "autofix", flag, value]);

    expect(result.success).toBe(false);
    expect(result.success ? "" : String(result.error)).toContain("Invalid option");
    expect(setupAutofix).not.toHaveBeenCalled();
  });
});

describe("beta warning", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test.each([
    [["ci", "branch"]],
    [["ci", "tag"]],
    [["ci", "preview", "--region", "us-west"]],
    [["ci", "env"]],
    [["ci", "autofix"]],
    [["deps"]],
    [["check"]],
    [["update"]],
    [["delete", "--yes", ".github/workflows/tailor-app.yml"]],
  ])("setup %j warns once that setup is a beta feature", async (argv) => {
    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});

    const result = await runCommand(setupCommand, argv);

    expect(result.success).toBe(true);
    expect(
      warnSpy.mock.calls.filter(([message]) => /beta feature/.test(String(message))),
    ).toHaveLength(1);
  });
});
