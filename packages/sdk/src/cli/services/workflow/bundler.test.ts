import * as fs from "node:fs";
import { tempDir, tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test, vi } from "vitest";
import { errorToJson } from "#/cli/errors/error-json";
import { errorSummary } from "#/cli/errors/errors";
import { extractInlineSourcemap } from "#/cli/function/stack-trace";
import { buildStartContext, normalizeFilePath } from "#/cli/services/workflow/start-context";
import { originalPositionAt } from "#/cli/test-helpers/sourcemap";
import { logger } from "#/cli/ui/logger";
import { assertDefined } from "#/utils/assert";
import {
  bundleWorkflowJobs,
  collectExecJobFunctionTargets,
  validateBundledDependencies,
  type BundleWorkflowJobsOptions,
} from "./bundler";

describe("bundleWorkflowJobs", () => {
  test.each([false, true])(
    "preserves error positions and drops a job nothing reads, with start calls %s",
    async (withStart) => {
      using tmp = tempDir("workflow-sourcemap-");
      const sourceFile = path.join(tmp.dir, "workflow.ts");
      fs.writeFileSync(
        sourceFile,
        `import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
export const step = createWorkflowJob({
  name: "step",
  body: async () => "step",
});
export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async (input: { fail?: boolean }) => {
${
  withStart
    ? `    await step.start(
      (() => {
        if (input.fail) throw new Error("ARGUMENT_POSITION");
        return {};
      })(),
    );`
    : ""
}
    throw new Error("WORKFLOW_POSITION");
  },
});
export default createWorkflow({ name: "flow", mainJob });
`,
      );
      const result = await bundleWorkflowJobs({
        allJobs: [
          { name: "step", exportName: "step", sourceFile },
          { name: "main-job", exportName: "mainJob", sourceFile },
        ],
        mainJobNames: ["step", "main-job"],
        startContext: await buildStartContext({ files: [sourceFile] }),
        baseDir: tmp.dir,
        inlineSourcemap: true,
      });
      const code = assertDefined(result.bundledCode.get("main-job"), "job missing");
      const traceMap = assertDefined(extractInlineSourcemap(code), "inline sourcemap missing");
      const positions = withStart
        ? ([
            ["ARGUMENT_POSITION", 11, 34],
            ["WORKFLOW_POSITION", 15, 14],
          ] as const)
        : ([["WORKFLOW_POSITION", 10, 14]] as const);
      for (const [message, line, column] of positions) {
        const messageOffset = code.indexOf(message);
        expect(messageOffset).toBeGreaterThan(-1);
        expect(
          originalPositionAt(traceMap, code, code.lastIndexOf("Error", messageOffset)),
        ).toMatchObject({
          source: expect.stringContaining("workflow.ts"),
          line,
          column,
        });
      }
      expect(result.bundledCode.get("step")).not.toContain("main-job");
    },
  );

  test("does not throw when no workflow jobs are provided", async () => {
    await expect(
      bundleWorkflowJobs({
        allJobs: [],
        mainJobNames: [],
        startContext: { modules: new Map() },
        baseDir: process.cwd(),
      }),
    ).resolves.toEqual({
      mainJobDeps: {},
      usedJobNames: [],
      bundledCode: new Map(),
      sourceFileState: expect.any(String),
    });
  });

  test("passes the mapped invoker to the job body", async () => {
    using tmp = tempDir("job-invoker-test-");
    const tmpDir = tmp.dir;
    const sourceFile = path.join(tmpDir, "workflow.ts");
    fs.writeFileSync(
      sourceFile,
      `
import { createWorkflowJob } from "@tailor-platform/sdk";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async (_input, { invoker }) => invoker,
});
`,
    );
    vi.stubGlobal("tailor", {
      context: {
        getInvoker: () => ({
          id: "invoker-id",
          type: "machine_user",
          workspaceId: "workspace-id",
          attributeMap: { role: "ADMIN" },
          attributes: [{ name: "role", value: "ADMIN" }],
        }),
      },
    });

    try {
      const result = await bundleWorkflowJobs({
        allJobs: [{ name: "main-job", exportName: "mainJob", sourceFile }],
        mainJobNames: ["main-job"],
        startContext: { modules: new Map() },
        baseDir: tmpDir,
        inlineSourcemap: true,
      });
      const code = result.bundledCode.get("main-job");
      expect(code).toBeDefined();
      const moduleUrl = `data:text/javascript;base64,${Buffer.from(code!).toString("base64")}`;
      const module = (await import(moduleUrl)) as { main: (input: unknown) => Promise<unknown> };

      await expect(module.main({})).resolves.toEqual({
        id: "invoker-id",
        type: "machine_user",
        workspaceId: "workspace-id",
        attributes: { role: "ADMIN" },
        attributeList: [{ name: "role", value: "ADMIN" }],
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test.each(["main", "input", "env", "invoker", "tailor"])(
    "runs a job exported as %s",
    async (exportName) => {
      using tmp = tempDir("job-export-name-test-");
      const tmpDir = tmp.dir;
      const sourceFile = path.join(tmpDir, "workflow.ts");
      fs.writeFileSync(
        sourceFile,
        `
import { createWorkflowJob } from "@tailor-platform/sdk";

export const ${exportName} = createWorkflowJob({
  name: "main-job",
  body: async (input, { env, invoker }) => ({ input, env, invokerId: invoker?.id }),
});
`,
      );
      vi.stubGlobal("tailor", {
        context: {
          getInvoker: () => ({
            id: "invoker-id",
            type: "machine_user",
            workspaceId: "workspace-id",
            attributeMap: {},
            attributes: [],
          }),
        },
      });

      try {
        const result = await bundleWorkflowJobs({
          allJobs: [{ name: "main-job", exportName, sourceFile }],
          mainJobNames: ["main-job"],
          startContext: { modules: new Map() },
          env: { APP_URL: "https://example.com" },
          baseDir: tmpDir,
          inlineSourcemap: true,
        });
        const code = assertDefined(result.bundledCode.get("main-job"), "job missing");
        const moduleUrl = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
        const module = (await import(moduleUrl)) as { main: (input: unknown) => Promise<unknown> };

        await expect(module.main({ a: 1 })).resolves.toEqual({
          input: { a: 1 },
          env: { APP_URL: "https://example.com" },
          invokerId: "invoker-id",
        });
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );

  test("runs a job exported as tailor that starts another job", async () => {
    using tmp = tempDir("job-exported-as-tailor-start-test-");
    const tmpDir = tmp.dir;
    const sourceFile = path.join(tmpDir, "workflow.ts");
    fs.writeFileSync(
      sourceFile,
      `
import { createWorkflowJob } from "@tailor-platform/sdk";

export const tailor = createWorkflowJob({
  name: "main-job",
  body: async (input) => await other.start(input),
});

export const other = createWorkflowJob({
  name: "other-job",
  body: async (input) => input,
});
`,
    );
    const execJobFunction = vi.fn((name: string, args: unknown) => ({ name, args }));
    vi.stubGlobal("tailor", {
      context: { getInvoker: () => null },
      workflow: { execJobFunction },
    });

    try {
      const result = await bundleWorkflowJobs({
        allJobs: [
          { name: "main-job", exportName: "tailor", sourceFile },
          { name: "other-job", exportName: "other", sourceFile },
        ],
        mainJobNames: ["main-job"],
        startContext: await buildStartContext({ files: [sourceFile] }),
        baseDir: tmpDir,
        inlineSourcemap: true,
      });
      const code = assertDefined(result.bundledCode.get("main-job"), "job missing");
      const moduleUrl = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
      const module = (await import(moduleUrl)) as { main: (input: unknown) => Promise<unknown> };

      await expect(module.main({ a: 1 })).resolves.toEqual({
        name: "other-job",
        args: { a: 1 },
      });
      expect(execJobFunction).toHaveBeenCalledExactlyOnceWith("other-job", { a: 1 });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test("reuses a prior call's usedJobNames/mainJobDeps instead of re-detecting reachability", async () => {
    using tmp = tempDir("reuse-used-jobs-test-");
    const tmpDir = tmp.dir;
    const sourceFile = path.join(tmpDir, "workflow.ts");
    fs.writeFileSync(
      sourceFile,
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => ({}),
});

export const unusedJob = createWorkflowJob({
  name: "unused-job",
  body: async () => ({}),
});

export default createWorkflow({ name: "main-workflow", mainJob });
`,
    );

    const allJobs = [
      { name: "main-job", exportName: "mainJob", sourceFile },
      { name: "unused-job", exportName: "unusedJob", sourceFile },
    ];
    const startContext = { modules: new Map() };

    const fresh = await bundleWorkflowJobs({
      allJobs,
      mainJobNames: ["main-job"],
      startContext,
      baseDir: tmpDir,
    });
    // Without a hint, reachability detection correctly drops the unused job.
    expect(fresh.usedJobNames).toEqual(["main-job"]);
    expect(fresh.bundledCode.has("unused-job")).toBe(false);

    const reused = await bundleWorkflowJobs({
      allJobs,
      mainJobNames: ["main-job"],
      startContext,
      baseDir: tmpDir,
      previousUsedJobs: {
        usedJobNames: ["main-job", "unused-job"],
        mainJobDeps: fresh.mainJobDeps,
        sourceFileState: fresh.sourceFileState,
      },
    });

    // A caller-supplied usedJobNames set is trusted as-is, not re-detected:
    // "unused-job" is bundled here only because it was passed in, proving
    // filterUsedJobs did not run again.
    expect(reused.usedJobNames).toEqual(["main-job", "unused-job"]);
    expect(reused.bundledCode.has("unused-job")).toBe(true);
  });

  test("falls back to full reachability detection when a source file changed since the prior call", async () => {
    using tmp = tempDir("stale-used-jobs-test-");
    const tmpDir = tmp.dir;
    const sourceFile = path.join(tmpDir, "workflow.ts");
    fs.writeFileSync(
      sourceFile,
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => ({}),
});

export const unusedJob = createWorkflowJob({
  name: "unused-job",
  body: async () => ({}),
});

export default createWorkflow({ name: "main-workflow", mainJob });
`,
    );

    const allJobs = [
      { name: "main-job", exportName: "mainJob", sourceFile },
      { name: "unused-job", exportName: "unusedJob", sourceFile },
    ];
    const startContext = { modules: new Map() };

    const fresh = await bundleWorkflowJobs({
      allJobs,
      mainJobNames: ["main-job"],
      startContext,
      baseDir: tmpDir,
    });

    // Touch the source file so its content-hash changes, simulating an edit
    // made between the first build and a later rebuild.
    fs.appendFileSync(sourceFile, "\n// touched\n");

    const rebuilt = await bundleWorkflowJobs({
      allJobs,
      mainJobNames: ["main-job"],
      startContext,
      baseDir: tmpDir,
      previousUsedJobs: {
        usedJobNames: ["main-job", "unused-job"],
        mainJobDeps: fresh.mainJobDeps,
        sourceFileState: fresh.sourceFileState,
      },
    });

    // The stale hint is discarded because the source changed, so reachability
    // is redetected from scratch and "unused-job" is correctly dropped again.
    expect(rebuilt.usedJobNames).toEqual(["main-job"]);
    expect(rebuilt.bundledCode.has("unused-job")).toBe(false);
    expect(rebuilt.sourceFileState).not.toEqual(fresh.sourceFileState);
  });

  test("rejects a job that references process.env", async () => {
    using tmp = tempDir("job-forbidden-global-");
    const tmpDir = tmp.dir;
    const sourceFile = path.join(tmpDir, "workflow.ts");
    fs.writeFileSync(
      sourceFile,
      `
import { createWorkflowJob } from "@tailor-platform/sdk";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => (process.env.SOME_FLAG === "1" ? 1 : 0),
});
`,
    );

    await expect(
      bundleWorkflowJobs({
        allJobs: [{ name: "main-job", exportName: "mainJob", sourceFile }],
        mainJobNames: ["main-job"],
        startContext: { modules: new Map() },
        baseDir: tmpDir,
      }),
    ).rejects.toThrow(
      /Workflow job "main-job" references a global unavailable in the Tailor Platform runtime: process/,
    );
  });

  async function bundleEncodingJob(
    packageName: string,
    options: Partial<BundleWorkflowJobsOptions>,
  ) {
    using tmp = tempDir("job-package-global-");
    const tmpDir = tmp.dir;
    const packageDir = path.join(tmpDir, "node_modules", packageName);
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(
      path.join(packageDir, "package.json"),
      JSON.stringify({ name: packageName, type: "module", exports: { ".": "./index.js" } }),
    );
    fs.writeFileSync(
      path.join(packageDir, "index.js"),
      'export const encode = (text) => Buffer.from(text).toString("base64");\n',
    );
    const sourceFile = path.join(tmpDir, "workflow.ts");
    fs.writeFileSync(
      sourceFile,
      `
import { createWorkflowJob } from "@tailor-platform/sdk";
import { encode } from "${packageName}";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => encode("hi"),
});
`,
    );

    return await bundleWorkflowJobs({
      allJobs: [{ name: "main-job", exportName: "mainJob", sourceFile }],
      mainJobNames: ["main-job"],
      startContext: { modules: new Map() },
      baseDir: tmpDir,
      ...options,
    });
  }

  test("bundles a job whose installed package references an allowed global", async () => {
    const result = await bundleEncodingJob("job-allowed-buffer-lib", {
      allowedRuntimeGlobals: { "job-allowed-buffer-lib": ["Buffer"] },
    });

    expect(result.bundledCode.get("main-job")).toBeDefined();
  });

  test("embeds the source text of installed packages in inline sourcemaps when asked to", async () => {
    const result = await bundleEncodingJob("job-sourcemap-lib", {
      allowedRuntimeGlobals: { "job-sourcemap-lib": ["Buffer"] },
      inlineSourcemap: true,
      inlineSourcemapDependencySources: true,
    });

    const traceMap = assertDefined(
      extractInlineSourcemap(assertDefined(result.bundledCode.get("main-job"), "job missing")),
      "inline sourcemap missing",
    );
    expect(traceMap.sourcesContent?.some((text) => text?.includes('toString("base64")'))).toBe(
      true,
    );
  });

  test("bundles a job whose dependency detects the environment with a UMD typeof ternary", async () => {
    using tmp = tempDir("job-umd-typeof-");
    const tmpDir = tmp.dir;
    fs.writeFileSync(
      path.join(tmpDir, "umd-lib.js"),
      `export const root = typeof global !== "undefined" ? global : typeof self !== "undefined" ? self : typeof window !== "undefined" ? window : {};\n`,
    );
    const sourceFile = path.join(tmpDir, "workflow.ts");
    fs.writeFileSync(
      sourceFile,
      `
import { createWorkflowJob } from "@tailor-platform/sdk";
import { root } from "./umd-lib.js";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => typeof root,
});
`,
    );

    const result = await bundleWorkflowJobs({
      allJobs: [{ name: "main-job", exportName: "mainJob", sourceFile }],
      mainJobNames: ["main-job"],
      startContext: { modules: new Map() },
      baseDir: tmpDir,
    });
    expect(result.bundledCode.get("main-job")).toBeDefined();
  });

  describe("statements that read another job of the file", () => {
    async function bundleFile(source: string, mainJobName = "main-job") {
      const dir = tempDirForTest("job-statements-test-");
      const sourceFile = path.join(dir, "workflow.ts");
      fs.writeFileSync(sourceFile, source);
      const { bundledCode } = await bundleWorkflowJobs({
        allJobs: [
          { name: "step", exportName: "step", sourceFile },
          { name: "main-job", exportName: "mainJob", sourceFile },
        ],
        mainJobNames: [mainJobName],
        startContext: await buildStartContext({ files: [sourceFile] }),
        baseDir: dir,
      });
      return bundledCode;
    }

    async function runJob(bundledCode: Map<string, string>, name: string) {
      vi.stubGlobal("tailor", {
        context: { getInvoker: () => null },
        workflow: { execJobFunction: (jobName: string) => `started ${jobName}` },
      });
      try {
        const code = assertDefined(bundledCode.get(name), `job ${name} missing`);
        const moduleUrl = `data:text/javascript;base64,${Buffer.from(code).toString("base64")}`;
        const module = (await import(moduleUrl)) as { main: (input: unknown) => Promise<unknown> };
        return await module.main({});
      } finally {
        vi.unstubAllGlobals();
      }
    }

    test.each([
      [
        "a const holds the workflow and a list reads the jobs",
        `
import { createWorkflow, createWorkflowJob as job } from "@tailor-platform/sdk";
export const step = job({ name: "step", publishEvents: true, body: () => "done" });
const published = [step].filter((it) => it.publishEvents).map((it) => it.name);
export const mainJob = job({ name: "main-job", body: () => [step.start(), ...published] });
const flow = createWorkflow({ name: "flow", mainJob });
export default flow;
`,
        ["started step", "step"],
      ],
      [
        "a helper function creates the workflow and a job's body is a method",
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
export const step = createWorkflowJob({ name: "step", async body() { return "done"; } });
export const mainJob = createWorkflowJob({ name: "main-job", body: () => step.start() });
const defineFlow = (job: typeof mainJob) => createWorkflow({ name: "flow", mainJob: job });
export default defineFlow(mainJob);
`,
        "started step",
      ],
      [
        "one statement declares both jobs",
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
export const step = createWorkflowJob({ name: "step", body: () => "done" }),
  mainJob = createWorkflowJob({ name: "main-job", body: () => step.start() });
export default createWorkflow({ name: "flow", mainJob });
`,
        "started step",
      ],
    ])("runs every job when %s", async (_form, source, mainJobResult) => {
      const bundledCode = await bundleFile(source);

      await expect(runJob(bundledCode, "main-job")).resolves.toEqual(mainJobResult);
      await expect(runJob(bundledCode, "step")).resolves.toBe("done");
    });

    test("fails a job that calls another job's body, naming that job", async () => {
      const bundledCode = await bundleFile(`
import { createWorkflowJob } from "@tailor-platform/sdk";
export const step = createWorkflowJob({ name: "step", body: () => "done" });
export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async (input, context) => await step.body(input, context),
});
`);

      await expect(runJob(bundledCode, "main-job")).rejects.toThrow(
        '.body() of workflow job "step" is not in the bundle of another job; call .start() instead.',
      );
    });

    test("bundles a job of a file whose workflow holds its main job inline", async () => {
      const bundledCode = await bundleFile(
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
export const step = createWorkflowJob({ name: "step", body: () => "done" });
export default createWorkflow({
  name: "flow",
  mainJob: createWorkflowJob({ name: "main-job", body: () => step.start() }),
});
`,
        "step",
      );

      await expect(runJob(bundledCode, "step")).resolves.toBe("done");
    });
  });

  describe("job start binding resolution", () => {
    function createTempDir() {
      return tempDirForTest("job-binding-test-");
    }

    test("resolves duplicate local export names from the job's module", async () => {
      const dir = createTempDir();
      const firstFile = path.join(dir, "first.ts");
      const secondFile = path.join(dir, "second.ts");
      fs.writeFileSync(
        firstFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const step = createWorkflowJob({ name: "step-a", body: async () => "a" });
export const mainA = createWorkflowJob({
  name: "main-a",
  body: async () => await step.start(),
});
export default createWorkflow({ name: "workflow-a", mainJob: mainA });
`,
      );
      fs.writeFileSync(
        secondFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const step = createWorkflowJob({ name: "step-b", body: async () => "b" });
export const mainB = createWorkflowJob({
  name: "main-b",
  body: async () => await step.start(),
});
export default createWorkflow({ name: "workflow-b", mainJob: mainB });
`,
      );
      const context = await buildStartContext({ files: [firstFile, secondFile] });

      const result = await bundleWorkflowJobs({
        allJobs: [
          { name: "step-a", exportName: "step", sourceFile: firstFile },
          { name: "main-a", exportName: "mainA", sourceFile: firstFile },
          { name: "step-b", exportName: "step", sourceFile: secondFile },
          { name: "main-b", exportName: "mainB", sourceFile: secondFile },
        ],
        mainJobNames: ["main-a"],
        startContext: context,
        baseDir: dir,
      });

      expect(result.mainJobDeps["main-a"]).toEqual(["main-a", "step-a"]);
      expect(result.usedJobNames).toEqual(["step-a", "main-a"]);
      expect(result.bundledCode.get("main-a")).toMatch(/execJobFunction\([`'"]step-a/);
      expect(result.bundledCode.get("main-a")).not.toMatch(/execJobFunction\([`'"]step-b/);
    });

    test("includes jobs referenced through aliased named imports", async () => {
      const dir = createTempDir();
      const jobsFile = path.join(dir, "jobs.ts");
      const callerFile = path.join(dir, "caller.ts");
      fs.writeFileSync(
        jobsFile,
        `
import { createWorkflowJob } from "@tailor-platform/sdk";
export const step = createWorkflowJob({ name: "step-a", body: async () => "a" });
`,
      );
      fs.writeFileSync(
        callerFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import { step as importedStep } from "./jobs";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => await importedStep.start(),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [jobsFile, callerFile] });

      const result = await bundleWorkflowJobs({
        allJobs: [
          { name: "step-a", exportName: "step", sourceFile: jobsFile },
          { name: "main-job", exportName: "mainJob", sourceFile: callerFile },
        ],
        mainJobNames: ["main-job"],
        startContext: context,
        baseDir: dir,
      });

      expect(result.mainJobDeps["main-job"]).toEqual(["main-job", "step-a"]);
      expect(result.usedJobNames).toEqual(["step-a", "main-job"]);
      expect(result.bundledCode.get("main-job")).toMatch(/execJobFunction\([`'"]step-a/);
    });

    function writeFactoryWorkflow(dir: string, exportLine: string) {
      const syncFile = path.join(dir, "sync.ts");
      fs.writeFileSync(
        syncFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

const defineSync = (mainJob: typeof syncStep) =>
  createWorkflow({ name: "sync-gl-balances", mainJob });
export const syncStep = createWorkflowJob({ name: "sync-step", body: async () => "synced" });
${exportLine}
`,
      );
      return syncFile;
    }

    function writeCaller(dir: string, importLine: string) {
      const callerFile = path.join(dir, "caller.ts");
      fs.writeFileSync(
        callerFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
${importLine}

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => await syncWorkflow.start({}),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      return callerFile;
    }

    test("rewrites .start() on a workflow-file default export created through a helper function", async () => {
      const dir = createTempDir();
      const syncFile = writeFactoryWorkflow(dir, "export default defineSync(syncStep);");
      const callerFile = writeCaller(dir, 'import syncWorkflow from "./sync";');
      const context = await buildStartContext({ files: [syncFile, callerFile] }, undefined, dir, [
        { workflow: { name: "sync-gl-balances" }, sourceFile: syncFile },
      ]);

      const result = await bundleWorkflowJobs({
        allJobs: [
          { name: "sync-step", exportName: "syncStep", sourceFile: syncFile },
          { name: "main-job", exportName: "mainJob", sourceFile: callerFile },
        ],
        mainJobNames: ["main-job"],
        startContext: context,
        baseDir: dir,
      });

      expect(result.bundledCode.get("main-job")).toMatch(/startWorkflow\([`'"]sync-gl-balances/);
    });

    test("throws when a job starts a workflow-file named export created through a helper function", async () => {
      const dir = createTempDir();
      const syncFile = writeFactoryWorkflow(
        dir,
        "export const syncWorkflow = defineSync(syncStep);",
      );
      const callerFile = writeCaller(dir, 'import { syncWorkflow } from "./sync";');
      const context = await buildStartContext(
        { files: [syncFile, callerFile] },
        undefined,
        dir,
        [],
      );

      await expect(
        bundleWorkflowJobs({
          allJobs: [
            { name: "sync-step", exportName: "syncStep", sourceFile: syncFile },
            { name: "main-job", exportName: "mainJob", sourceFile: callerFile },
          ],
          mainJobNames: ["main-job"],
          startContext: context,
          baseDir: dir,
        }),
      ).rejects.toSatisfy((error: unknown) => {
        expect(errorToJson(error)).toMatchObject({
          error: {
            code: "WORKFLOW_START_TARGET_UNDETECTABLE",
            message: expect.stringMatching(
              /caller\.ts: syncWorkflow\.start\(\) cannot be rewritten/,
            ),
            context: { file: callerFile, importSource: "./sync", importedName: "syncWorkflow" },
          },
        });
        return true;
      });
    });

    test("includes jobs referenced through a namespace import", async () => {
      const dir = createTempDir();
      const jobsFile = path.join(dir, "jobs.ts");
      const callerFile = path.join(dir, "caller.ts");
      fs.writeFileSync(
        jobsFile,
        `
import { createWorkflowJob } from "@tailor-platform/sdk";
export const step = createWorkflowJob({ name: "step-a", body: async () => "a" });
`,
      );
      fs.writeFileSync(
        callerFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import * as jobs from "./jobs";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => await jobs.step.start(),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [jobsFile, callerFile] });

      const result = await bundleWorkflowJobs({
        allJobs: [
          { name: "step-a", exportName: "step", sourceFile: jobsFile },
          { name: "main-job", exportName: "mainJob", sourceFile: callerFile },
        ],
        mainJobNames: ["main-job"],
        startContext: context,
        baseDir: dir,
      });

      expect(result.mainJobDeps["main-job"]).toEqual(["main-job", "step-a"]);
      expect(result.bundledCode.get("main-job")).toMatch(/execJobFunction\([`'"]step-a/);
    });

    test("does not include a job whose binding is shadowed by a parameter", async () => {
      const dir = createTempDir();
      const workflowFile = path.join(dir, "workflow.ts");
      fs.writeFileSync(
        workflowFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const step = createWorkflowJob({ name: "step-a", body: async () => "a" });
export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async (step: { start(): Promise<string> }) => await step.start(),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [workflowFile] });

      const result = await bundleWorkflowJobs({
        allJobs: [
          { name: "step-a", exportName: "step", sourceFile: workflowFile },
          { name: "main-job", exportName: "mainJob", sourceFile: workflowFile },
        ],
        mainJobNames: ["main-job"],
        startContext: context,
        baseDir: dir,
      });

      expect(result.mainJobDeps["main-job"]).toEqual(["main-job"]);
      expect(result.usedJobNames).toEqual(["main-job"]);
      expect(result.bundledCode.get("main-job")).not.toContain("execJobFunction");
    });

    test("throws when a job's name/body is not statically literal", async () => {
      const dir = createTempDir();
      const workflowFile = path.join(dir, "workflow.ts");
      fs.writeFileSync(
        workflowFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

const nonLiteralBody = async () => "value";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: nonLiteralBody,
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [workflowFile] });

      await expect(
        bundleWorkflowJobs({
          allJobs: [{ name: "main-job", exportName: "mainJob", sourceFile: workflowFile }],
          mainJobNames: ["main-job"],
          startContext: context,
          baseDir: dir,
        }),
      ).rejects.toMatchObject({
        code: "WORKFLOW_JOB_UNDETECTABLE",
        message: 'Workflow job "main-job" (export "mainJob") could not be statically detected.',
        suggestion: expect.stringContaining('"name" a string literal'),
        context: { file: workflowFile, jobName: "main-job", exportName: "mainJob" },
      });
    });

    test("throws a parse error (not a misleading literal-config error) for a syntax error", async () => {
      const dir = createTempDir();
      const workflowFile = path.join(dir, "workflow.ts");
      fs.writeFileSync(
        workflowFile,
        `
import { createWorkflowJob } from "@tailor-platform/sdk";

export const step = createWorkflowJob({ name: "step-a", body: async () => "a" });

this is not valid syntax &&&
`,
      );
      const context = await buildStartContext({ files: [workflowFile] });

      await expect(
        bundleWorkflowJobs({
          allJobs: [{ name: "step-a", exportName: "step", sourceFile: workflowFile }],
          mainJobNames: ["step-a"],
          startContext: context,
          baseDir: dir,
        }),
      ).rejects.toMatchObject({
        code: "WORKFLOW_SOURCE_PARSE_FAILED",
        message: expect.stringMatching(/^Failed to parse workflow source: /),
        context: { file: workflowFile },
      });
    });

    test("throws when a start() call is factored outside any job body", async () => {
      const dir = createTempDir();
      const workflowFile = path.join(dir, "workflow.ts");
      fs.writeFileSync(
        workflowFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const step = createWorkflowJob({ name: "step-a", body: async () => "a" });

async function runStep() {
  return await step.start();
}

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => await runStep(),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [workflowFile] });

      await expect(
        bundleWorkflowJobs({
          allJobs: [
            { name: "step-a", exportName: "step", sourceFile: workflowFile },
            { name: "main-job", exportName: "mainJob", sourceFile: workflowFile },
          ],
          mainJobNames: ["main-job"],
          startContext: context,
          baseDir: dir,
        }),
      ).rejects.toMatchObject({
        code: "WORKFLOW_JOB_UNDETECTABLE",
        message: expect.stringMatching(/step-a/),
      });
    });

    test("throws when a start() call is factored into a helper in another file", async () => {
      const dir = createTempDir();
      const jobsFile = path.join(dir, "jobs.ts");
      const helpersFile = path.join(dir, "helpers.ts");
      const workflowFile = path.join(dir, "workflow.ts");
      fs.writeFileSync(
        jobsFile,
        `
import { createWorkflowJob } from "@tailor-platform/sdk";
export const step = createWorkflowJob({ name: "step-a", body: async () => "a" });
`,
      );
      fs.writeFileSync(
        helpersFile,
        `
import { step } from "./jobs";
export async function runStep() {
  return await step.start();
}
`,
      );
      fs.writeFileSync(
        workflowFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import { runStep } from "./helpers";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => await runStep(),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [jobsFile, helpersFile, workflowFile] });

      await expect(
        bundleWorkflowJobs({
          allJobs: [
            { name: "step-a", exportName: "step", sourceFile: jobsFile },
            { name: "main-job", exportName: "mainJob", sourceFile: workflowFile },
          ],
          mainJobNames: ["main-job"],
          startContext: context,
          baseDir: dir,
        }),
      ).rejects.toMatchObject({
        code: "WORKFLOW_JOB_UNDETECTABLE",
        message: expect.stringMatching(/step-a/),
      });
    });

    test("throws when a job starts a job defined in a file outside workflow.files", async () => {
      const dir = createTempDir();
      const workflowsDir = path.join(dir, "workflows");
      fs.mkdirSync(workflowsDir);

      const subFile = path.join(workflowsDir, "sub.ts");
      const mainFile = path.join(workflowsDir, "main.ts");
      fs.writeFileSync(
        subFile,
        `
import { createWorkflowJob } from "@tailor-platform/sdk";
export const sub = createWorkflowJob({ name: "sub-job", body: async () => "sub" });
`,
      );
      fs.writeFileSync(
        mainFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import { sub } from "./sub";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => await sub.start(),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [mainFile] });

      await expect(
        bundleWorkflowJobs({
          allJobs: [{ name: "main-job", exportName: "mainJob", sourceFile: mainFile }],
          mainJobNames: ["main-job"],
          startContext: context,
          baseDir: dir,
        }),
      ).rejects.toMatchObject({
        code: "WORKFLOW_START_TARGET_OUTSIDE_FILES",
        context: { targetName: "sub-job", targetFile: subFile },
      });
    });

    test("throws when a helper outside workflow.files starts a job it defines", async () => {
      const dir = createTempDir();
      const workflowsDir = path.join(dir, "workflows");
      const libDir = path.join(dir, "lib");
      fs.mkdirSync(workflowsDir);
      fs.mkdirSync(libDir);

      const notifyFile = path.join(libDir, "notify.ts");
      const mainFile = path.join(workflowsDir, "main.ts");
      fs.writeFileSync(
        notifyFile,
        `
import { createWorkflowJob } from "@tailor-platform/sdk";
export const notifyJob = createWorkflowJob({ name: "notify-job", body: async () => "sent" });
export async function notify() {
  return await notifyJob.start();
}
`,
      );
      fs.writeFileSync(
        mainFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import { notify } from "../lib/notify";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => await notify(),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [mainFile] });

      await expect(
        bundleWorkflowJobs({
          allJobs: [{ name: "main-job", exportName: "mainJob", sourceFile: mainFile }],
          mainJobNames: ["main-job"],
          startContext: context,
          baseDir: dir,
        }),
      ).rejects.toMatchObject({
        code: "WORKFLOW_START_TARGET_OUTSIDE_FILES",
        context: { callee: "notifyJob.start", targetName: "notify-job", targetFile: notifyFile },
      });
    });

    test("throws when a factored-out start() call lives in a file outside workflow.files", async () => {
      const dir = createTempDir();
      const workflowsDir = path.join(dir, "workflows");
      const sharedDir = path.join(dir, "shared");
      fs.mkdirSync(workflowsDir);
      fs.mkdirSync(sharedDir);

      const jobsFile = path.join(workflowsDir, "jobs.ts");
      const helpersFile = path.join(sharedDir, "helpers.ts");
      const workflowFile = path.join(workflowsDir, "workflow.ts");
      fs.writeFileSync(
        jobsFile,
        `
import { createWorkflowJob } from "@tailor-platform/sdk";
export const step = createWorkflowJob({ name: "step-a", body: async () => "a" });
`,
      );
      fs.writeFileSync(
        helpersFile,
        `
import { step } from "../workflows/jobs";
export async function runStep() {
  return await step.start();
}
`,
      );
      fs.writeFileSync(
        workflowFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import { runStep } from "../shared/helpers";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => await runStep(),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      // workflow.files only covers workflows/**, not shared/** — the start-call
      // rewrite still resolves helpersFile's import, but StartContext.modules
      // never scans it, so this case can only be caught at the bundle output.
      const context = await buildStartContext({ files: [jobsFile, workflowFile] });

      await expect(
        bundleWorkflowJobs({
          allJobs: [
            { name: "step-a", exportName: "step", sourceFile: jobsFile },
            { name: "main-job", exportName: "mainJob", sourceFile: workflowFile },
          ],
          mainJobNames: ["main-job"],
          startContext: context,
          baseDir: dir,
        }),
      ).rejects.toMatchObject({
        code: "WORKFLOW_JOB_UNDETECTABLE",
        message: expect.stringMatching(/step-a/),
      });
    });

    test("does not log a success message when bundle-output validation fails", async () => {
      const dir = createTempDir();
      const workflowsDir = path.join(dir, "workflows");
      const sharedDir = path.join(dir, "shared");
      fs.mkdirSync(workflowsDir);
      fs.mkdirSync(sharedDir);

      const jobsFile = path.join(workflowsDir, "jobs.ts");
      const helpersFile = path.join(sharedDir, "helpers.ts");
      const workflowFile = path.join(workflowsDir, "workflow.ts");
      fs.writeFileSync(
        jobsFile,
        `
import { createWorkflowJob } from "@tailor-platform/sdk";
export const step = createWorkflowJob({ name: "step-a", body: async () => "a" });
`,
      );
      fs.writeFileSync(
        helpersFile,
        `
import { step } from "../workflows/jobs";
export async function runStep() {
  return await step.start();
}
`,
      );
      fs.writeFileSync(
        workflowFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import { runStep } from "../shared/helpers";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => await runStep(),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [jobsFile, workflowFile] });

      const logSpy = vi.spyOn(logger, "debug").mockImplementation(() => {});
      try {
        await expect(
          bundleWorkflowJobs({
            allJobs: [
              { name: "step-a", exportName: "step", sourceFile: jobsFile },
              { name: "main-job", exportName: "mainJob", sourceFile: workflowFile },
            ],
            mainJobNames: ["main-job"],
            startContext: context,
            baseDir: dir,
          }),
        ).rejects.toMatchObject({
          code: "WORKFLOW_JOB_UNDETECTABLE",
          message: expect.stringMatching(/step-a/),
        });

        expect(logSpy.mock.calls.some(([message]) => message.includes("Bundled"))).toBe(false);
      } finally {
        logSpy.mockRestore();
      }
    });

    test("throws when a job body calls the ambient execJobFunction directly, even already inside the body", async () => {
      const dir = createTempDir();
      const workflowFile = path.join(dir, "workflow.ts");
      fs.writeFileSync(
        workflowFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const worker = createWorkflowJob({ name: "worker", body: async () => "done" });

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async (input: unknown) => await tailor.workflow.execJobFunction("worker", input),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [workflowFile] });

      let error: unknown;
      try {
        await bundleWorkflowJobs({
          allJobs: [
            { name: "worker", exportName: "worker", sourceFile: workflowFile },
            { name: "main-job", exportName: "mainJob", sourceFile: workflowFile },
          ],
          mainJobNames: ["main-job"],
          startContext: context,
          baseDir: dir,
        });
      } catch (caught) {
        error = caught;
      }

      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ code: "WORKFLOW_JOB_UNDETECTABLE" });
      expect(errorSummary(error)).toMatch(/worker.*\.start\(/s);
      expect(errorSummary(error)).not.toMatch(/move.*inside/i);
    });

    test("throws when a job body calls the imported workflow.execJobFunction directly (previously silent)", async () => {
      const dir = createTempDir();
      const workflowFile = path.join(dir, "workflow.ts");
      fs.writeFileSync(
        workflowFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import { workflow } from "@tailor-platform/sdk/runtime";

export const worker = createWorkflowJob({ name: "worker", body: async () => "done" });

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async (input: unknown) => await workflow.execJobFunction("worker", input),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [workflowFile] });

      await expect(
        bundleWorkflowJobs({
          allJobs: [
            { name: "worker", exportName: "worker", sourceFile: workflowFile },
            { name: "main-job", exportName: "mainJob", sourceFile: workflowFile },
          ],
          mainJobNames: ["main-job"],
          startContext: context,
          baseDir: dir,
        }),
      ).rejects.toMatchObject({
        code: "WORKFLOW_JOB_UNDETECTABLE",
        message: expect.stringMatching(/execJobFunction\("worker", \.\.\.\) directly/),
        suggestion: expect.stringMatching(/"worker" job's \.start\(/),
        context: { file: workflowFile, targetJobName: "worker" },
      });
    });

    test("throws when a job body calls execJobFunction via an aliased runtime import", async () => {
      const dir = createTempDir();
      const workflowFile = path.join(dir, "workflow.ts");
      fs.writeFileSync(
        workflowFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import { workflow as wf } from "@tailor-platform/sdk/runtime/workflow";

export const worker = createWorkflowJob({ name: "worker", body: async () => "done" });

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async (input: unknown) => await wf.execJobFunction("worker", input),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [workflowFile] });

      await expect(
        bundleWorkflowJobs({
          allJobs: [
            { name: "worker", exportName: "worker", sourceFile: workflowFile },
            { name: "main-job", exportName: "mainJob", sourceFile: workflowFile },
          ],
          mainJobNames: ["main-job"],
          startContext: context,
          baseDir: dir,
        }),
      ).rejects.toMatchObject({
        code: "WORKFLOW_JOB_UNDETECTABLE",
        message: expect.stringMatching(/execJobFunction\("worker", \.\.\.\) directly/),
        suggestion: expect.stringMatching(/"worker" job's \.start\(/),
        context: { file: workflowFile, targetJobName: "worker" },
      });
    });

    test("throws with a job-name-can't-be-resolved message when the execJobFunction target isn't a string literal", async () => {
      const dir = createTempDir();
      const workflowFile = path.join(dir, "workflow.ts");
      fs.writeFileSync(
        workflowFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async (input: { jobName: string }) =>
    await tailor.workflow.execJobFunction(input.jobName, input),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [workflowFile] });

      await expect(
        bundleWorkflowJobs({
          allJobs: [{ name: "main-job", exportName: "mainJob", sourceFile: workflowFile }],
          mainJobNames: ["main-job"],
          startContext: context,
          baseDir: dir,
        }),
      ).rejects.toMatchObject({
        code: "WORKFLOW_JOB_UNDETECTABLE",
        message: expect.stringMatching(/isn't a string literal/),
      });
    });

    test("does not throw for a user-defined object with its own execJobFunction method", async () => {
      const dir = createTempDir();
      const workflowFile = path.join(dir, "workflow.ts");
      fs.writeFileSync(
        workflowFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

const myApi = { execJobFunction: (name: string) => name };

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => myApi.execJobFunction("not-a-workflow-job"),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [workflowFile] });

      const result = await bundleWorkflowJobs({
        allJobs: [{ name: "main-job", exportName: "mainJob", sourceFile: workflowFile }],
        mainJobNames: ["main-job"],
        startContext: context,
        baseDir: dir,
      });

      expect(result.usedJobNames).toEqual(["main-job"]);
    });

    test("does not throw when the runtime workflow import is type-only", async () => {
      const dir = createTempDir();
      const workflowFile = path.join(dir, "workflow.ts");
      fs.writeFileSync(
        workflowFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import type { workflow } from "@tailor-platform/sdk/runtime";

function callLocalWorkflow(workflow: { execJobFunction: (name: string) => string }) {
  return workflow.execJobFunction("not-a-workflow-job");
}

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => callLocalWorkflow({ execJobFunction: (name) => name }),
});
export default createWorkflow({ name: "workflow", mainJob });
`,
      );
      const context = await buildStartContext({ files: [workflowFile] });

      const result = await bundleWorkflowJobs({
        allJobs: [{ name: "main-job", exportName: "mainJob", sourceFile: workflowFile }],
        mainJobNames: ["main-job"],
        startContext: context,
        baseDir: dir,
      });

      expect(result.usedJobNames).toEqual(["main-job"]);
    });
  });

  describe("cross-file workflow default import", () => {
    type BuildBundleFixtureOptions = {
      ext: string;
      importPath: string;
      startArgs?: string;
      tsconfigPaths?: Record<string, string[]>;
    };

    const buildBundleFixture = (options: BuildBundleFixtureOptions) => {
      const {
        ext,
        importPath,
        startArgs = `{ input: 0 }, { invoker: "admin" }`,
        tsconfigPaths,
      } = options;

      const tmpDir = tempDirForTest("bundler-test-");
      if (tsconfigPaths) {
        fs.writeFileSync(
          path.join(tmpDir, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: {
              paths: {
                "@tailor-platform/sdk": [
                  path.resolve(import.meta.dirname, "../../../configure/index.ts"),
                ],
                ...tsconfigPaths,
              },
            },
          }),
        );
      }

      const simpleFile = path.join(tmpDir, `simple.${ext}`);
      fs.writeFileSync(
        simpleFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";

export const step1 = createWorkflowJob({
  name: "step1",
  body: (args: { input: number }) => {
    return { result: args.input + 1 };
  },
});

export default createWorkflow({
  name: "simple-workflow",
  mainJob: step1,
});
`,
      );

      const callerFile = path.join(tmpDir, `caller.${ext}`);
      fs.writeFileSync(
        callerFile,
        `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
import simpleWorkflow from "${importPath}";

export const callerJob = createWorkflowJob({
  name: "caller-job",
  body: async () => {
    const executionId = await simpleWorkflow.start(${startArgs});
    return { executionId };
  },
});

export default createWorkflow({
  name: "caller-workflow",
  mainJob: callerJob,
});
`,
      );

      const allJobs = [
        { name: "step1", exportName: "step1", sourceFile: simpleFile },
        { name: "caller-job", exportName: "callerJob", sourceFile: callerFile },
      ];
      const mainJobNames = ["caller-job"];

      const startContext = {
        modules: new Map([
          [
            normalizeFilePath(simpleFile),
            {
              sourceFile: simpleFile,
              localBindings: new Map([["step1", { kind: "job" as const, name: "step1" }]]),
              exports: new Map([
                ["step1", { kind: "job" as const, name: "step1" }],
                ["default", { kind: "workflow" as const, name: "simple-workflow" }],
              ]),
            },
          ],
          [
            normalizeFilePath(callerFile),
            {
              sourceFile: callerFile,
              localBindings: new Map([["callerJob", { kind: "job" as const, name: "caller-job" }]]),
              exports: new Map([
                ["callerJob", { kind: "job" as const, name: "caller-job" }],
                ["default", { kind: "workflow" as const, name: "caller-workflow" }],
              ]),
            },
          ],
        ]),
        authNamespace: "default",
      };

      return bundleWorkflowJobs({ allJobs, mainJobNames, startContext, baseDir: tmpDir });
    };

    test.each([
      { label: "cross-file default import", ext: "ts", importPath: "./simple" },
      { label: ".mts dependency files", ext: "mts", importPath: "./simple.mjs" },
      {
        label: "a tsconfig paths alias import",
        ext: "ts",
        importPath: "@/simple",
        tsconfigPaths: { "@/*": ["./*"] },
      },
    ])("transforms workflow.start() from $label", async (options) => {
      const result = await buildBundleFixture(options);

      expect(result.bundledCode.has("caller-job")).toBe(true);
      const callerCode = result.bundledCode.get("caller-job")!;

      // The start call should be transformed to startWorkflow
      expect(callerCode).toContain("startWorkflow");
      // The raw simpleWorkflow.start() should NOT remain in the bundle
      expect(callerCode).not.toContain("simpleWorkflow.start");
    });

    test("strips platform-bundle-only symbols from cross-file default import", async () => {
      const result = await buildBundleFixture({ ext: "ts", importPath: "./simple" });

      // The platform bundle must fold away the __TAILOR_PLATFORM_BUNDLE gate and
      // tree-shake every test-only symbol; otherwise an unsubstituted process.env.*
      // reaches the Platform Web runtime (no `process`) and crashes.
      for (const code of result.bundledCode.values()) {
        expect(code).not.toContain("process.env.__TAILOR_PLATFORM_BUNDLE");
        expect(code).not.toContain("async_hooks");
        expect(code).not.toContain("job-registry");
        expect(code).not.toContain("registerJob");
        expect(code).not.toContain("platformSerialize");
      }
    });

    test("transforms workflow.start() without an options argument", async () => {
      const result = await buildBundleFixture({
        ext: "ts",
        importPath: "./simple",
        startArgs: "{ input: 0 }",
      });

      expect(result.bundledCode.has("caller-job")).toBe(true);
      const callerCode = result.bundledCode.get("caller-job")!;

      expect(callerCode).toContain("startWorkflow");
      expect(callerCode).not.toContain("simpleWorkflow.start");
    });
  });

  describe("collectExecJobFunctionTargets", () => {
    test("throws instead of silently returning no targets for unparseable code", () => {
      expect(() => collectExecJobFunctionTargets("this is not valid js &&&")).toThrow(/parse/i);
    });

    test.each(["tailor", "globalThis.tailor"])(
      "finds a statically-named execJobFunction target on %s.workflow",
      (root) => {
        expect(
          collectExecJobFunctionTargets(`${root}.workflow.execJobFunction(\`step-a\`, void 0)`),
        ).toEqual(["step-a"]);
      },
    );

    test.each(["foo.tailor", "globalThis[tailor]"])(
      "ignores execJobFunction on %s.workflow",
      (root) => {
        expect(collectExecJobFunctionTargets(`${root}.workflow.execJobFunction("step-a")`)).toEqual(
          [],
        );
      },
    );
  });

  describe("validateBundledDependencies", () => {
    test("names the caller job when its bundled code fails to parse", () => {
      const bundledCode = new Map([["main-job", "this is not valid js &&&"]]);
      expect(() => validateBundledDependencies(bundledCode, ["main-job"])).toThrow(/main-job/);
    });

    test("explains a call to a job that was not bundled outside the message", () => {
      const bundledCode = new Map([
        ["main-job", "globalThis.tailor.workflow.execJobFunction(`step-a`, void 0)"],
      ]);

      expect(() => validateBundledDependencies(bundledCode, ["main-job"])).toThrow(
        expect.objectContaining({
          code: "WORKFLOW_JOB_UNDETECTABLE",
          message:
            'Workflow job "main-job" calls execJobFunction("step-a", ...), but "step-a" was not ' +
            "detected as a dependency and is not included in the bundle.",
          details: 'The call is usually the result of a rewritten "step-a" job .start() call.',
          context: { callerJobName: "main-job", targetJobName: "step-a" },
        }),
      );
    });

    test("does not throw when every target is bundled", () => {
      const bundledCode = new Map([
        ["main-job", "globalThis.tailor.workflow.execJobFunction(`step-a`, void 0)"],
      ]);
      expect(() => validateBundledDependencies(bundledCode, ["main-job", "step-a"])).not.toThrow();
    });
  });
});

describe("bundleWorkflowJobs date default", () => {
  test("folds the configured date default into job bundles", async () => {
    using tmp = tempDir("job-date-default-");
    const tmpDir = tmp.dir;
    const sourceFile = path.join(tmpDir, "workflow.ts");
    fs.writeFileSync(
      sourceFile,
      `
import { createWorkflowJob } from "@tailor-platform/sdk";

export const mainJob = createWorkflowJob({
  name: "main-job",
  body: async () => globalThis.process?.env.__TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT,
});
`,
    );
    const result = await bundleWorkflowJobs({
      allJobs: [{ name: "main-job", exportName: "mainJob", sourceFile }],
      mainJobNames: ["main-job"],
      startContext: { modules: new Map() },
      baseDir: tmpDir,
      dateDefault: "temporal",
    });
    expect(result.bundledCode.get("main-job")).toMatch(/["'`]temporal["'`]/);
  });
});
