import { mkdirSync, writeFileSync } from "node:fs";
import { tempDir, tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { describe, expect, test, vi } from "vitest";
import { collectWarnings } from "#/cli/errors/warnings";
import { transformStartCalls } from "#/cli/services/workflow/start-transformer";
import { logger } from "#/cli/ui/logger";
import {
  buildStartContext,
  normalizeFilePath,
  parseStartModule,
  serializeStartContext,
  type StartContext,
  type StartModuleBindings,
} from "./start-context";

describe("serializeStartContext", () => {
  function emptyContext(): StartContext {
    return { modules: new Map() };
  }

  function bindings(localBindings: StartModuleBindings["localBindings"]): StartModuleBindings {
    return { sourceFile: "test.ts", localBindings, exports: new Map(localBindings) };
  }

  test("returns empty string for undefined", () => {
    expect(serializeStartContext(undefined)).toBe("");
  });

  test("returns deterministic output for empty maps", () => {
    expect(serializeStartContext(emptyContext())).toBe("[]");
  });

  test("changes with the Auth namespaces of the machine users", () => {
    const context = (namespace: string) => ({
      ...emptyContext(),
      machineUserAuthNamespaces: new Map([["batch", [namespace]]]),
    });

    expect(serializeStartContext(context("shop-auth"))).not.toBe(
      serializeStartContext(context("admin-auth")),
    );
  });

  test("returns same output regardless of map insertion order", () => {
    const first = emptyContext();
    first.modules.set(
      "/b",
      bindings(new Map([["workflow", { kind: "workflow", name: "WorkflowB" }]])),
    );
    first.modules.set(
      "/a",
      bindings(new Map([["workflow", { kind: "workflow", name: "WorkflowA" }]])),
    );

    const second = emptyContext();
    second.modules.set(
      "/a",
      bindings(new Map([["workflow", { kind: "workflow", name: "WorkflowA" }]])),
    );
    second.modules.set(
      "/b",
      bindings(new Map([["workflow", { kind: "workflow", name: "WorkflowB" }]])),
    );

    expect(serializeStartContext(first)).toBe(serializeStartContext(second));
  });

  test("returns different output when map content differs", () => {
    const first = emptyContext();
    first.modules.set("/jobs", bindings(new Map([["job", { kind: "job", name: "ProcessOrder" }]])));
    const second = emptyContext();
    second.modules.set(
      "/jobs",
      bindings(new Map([["job", { kind: "job", name: "ProcessPayment" }]])),
    );

    expect(serializeStartContext(first)).not.toBe(serializeStartContext(second));
  });

  test("distinguishes entries in different maps", () => {
    const first = emptyContext();
    first.modules.set(
      "/module",
      bindings(new Map([["target", { kind: "workflow", name: "Name" }]])),
    );
    const second = emptyContext();
    second.modules.set("/module", bindings(new Map([["target", { kind: "job", name: "Name" }]])));

    expect(serializeStartContext(first)).not.toBe(serializeStartContext(second));
  });
});

describe("buildStartContext", () => {
  async function createDuplicateExportContext() {
    const dir = tempDirForTest("start-context-");
    const firstPath = path.join(dir, "first.ts");
    const secondPath = path.join(dir, "second.ts");
    const firstSource = `
import { createWorkflowJob } from "@tailor-platform/sdk";
export const step = createWorkflowJob({ name: "step-a", body: async () => "a" });
`;
    const secondSource = `
import { createWorkflowJob } from "@tailor-platform/sdk";
export const step = createWorkflowJob({ name: "step-b", body: async () => "b" });
`;
    writeFileSync(firstPath, firstSource);
    writeFileSync(secondPath, secondSource);
    const context = await buildStartContext({ files: [firstPath, secondPath] });
    return { context, firstPath, firstSource, dir };
  }

  function transform(source: string, currentFilePath: string, context: StartContext) {
    return transformStartCalls(source, context, currentFilePath).toString();
  }

  test("resolves duplicate local export names from the current module", async () => {
    const { context, firstPath, firstSource } = await createDuplicateExportContext();

    const result = transform(`${firstSource}\nawait step.start();\n`, firstPath, context);

    expect(result).toContain('tailor.workflow.execJobFunction("step-a", undefined)');
    expect(result).not.toContain('tailor.workflow.execJobFunction("step-b"');
  });

  test("resolves aliased named imports", async () => {
    const { context, dir } = await createDuplicateExportContext();
    const source = `
import { step as importedStep } from "./first";
await importedStep.start();
`;

    const result = transform(source, path.join(dir, "caller.ts"), context);

    expect(result).toContain('tailor.workflow.execJobFunction("step-a", undefined)');
    expect(result).not.toContain("importedStep.start()");
  });

  test("resolves relative default workflow imports", async () => {
    const { dir } = await createDuplicateExportContext();
    const workflowPath = path.join(dir, "workflow.ts");
    writeFileSync(
      workflowPath,
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
const mainJob = createWorkflowJob({ name: "main-job", body: async () => "done" });
export default createWorkflow({ name: "workflow-a", mainJob });
`,
    );
    const context = await buildStartContext({ files: [workflowPath] });
    const source = `
import workflow from "./workflow";
await workflow.start();
`;

    const result = transform(source, path.join(dir, "caller.ts"), context);

    expect(result).toContain('import workflow from "./workflow"');
    expect(result).toContain('tailor.workflow.startWorkflow("workflow-a", undefined)');
  });

  test("binds a default export to the loaded workflow's name over the name written in the source", async () => {
    const { dir } = await createDuplicateExportContext();
    const workflowPath = path.join(dir, "workflow.ts");
    writeFileSync(
      workflowPath,
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
const mainJob = createWorkflowJob({ name: "main-job", body: async () => "done" });
export default createWorkflow({ name: "from-source", mainJob });
`,
    );
    const context = await buildStartContext({ files: [workflowPath] }, undefined, dir, [
      { workflow: { name: "from-runtime" }, sourceFile: workflowPath },
    ]);
    const source = `
import workflow from "./workflow";
await workflow.start();
`;

    const result = transform(source, path.join(dir, "caller.ts"), context);

    expect(result).toContain('tailor.workflow.startWorkflow("from-runtime", undefined)');
  });

  test("preserves a namespace import paired with a transformed default import", async () => {
    const { dir } = await createDuplicateExportContext();
    const workflowPath = path.join(dir, "workflow.ts");
    writeFileSync(
      workflowPath,
      `
import { createWorkflow, createWorkflowJob } from "@tailor-platform/sdk";
const mainJob = createWorkflowJob({ name: "main-job", body: async () => "done" });
export default createWorkflow({ name: "workflow-a", mainJob });
`,
    );
    const context = await buildStartContext({ files: [workflowPath] });
    const source = `
import workflow, * as helpers from "./workflow";
console.log(helpers);
await workflow.start();
`;

    const result = transform(source, path.join(dir, "caller.ts"), context);

    expect(result).toContain('import workflow, * as helpers from "./workflow"');
    expect(result).toContain("console.log(helpers)");
    expect(result).toContain('tailor.workflow.startWorkflow("workflow-a", undefined)');
  });

  test("does not transform an imported job shadowed by a parameter", async () => {
    const { context, dir } = await createDuplicateExportContext();
    const source = `
import { step } from "./first";
await step.start({ source: "outer" });
async function run(step: { start(): Promise<string> }) {
  return step.start();
}
`;

    const result = transform(source, path.join(dir, "caller.ts"), context);

    expect(result).toContain('execJobFunction("step-a", { source: "outer" })');
    expect(result).toContain("return step.start()");
  });

  test("does not transform an imported job shadowed by a local variable", async () => {
    const { context, dir } = await createDuplicateExportContext();
    const source = `
import { step } from "./first";
await step.start({ source: "outer" });
async function run() {
  const step = { start: async () => "local" };
  return step.start();
}
`;

    const result = transform(source, path.join(dir, "caller.ts"), context);

    expect(result).toContain('execJobFunction("step-a", { source: "outer" })');
    expect(result).toContain("return step.start()");
  });

  test("does not transform a local object with a start method", async () => {
    const { context, dir } = await createDuplicateExportContext();
    const source = `
const step = { start: async () => "local" };
await step.start();
`;

    const result = transform(source, path.join(dir, "caller.ts"), context);

    expect(result).toContain("await step.start()");
    expect(result).not.toContain("tailor.workflow.execJobFunction");
  });

  test("escapes job and workflow names in generated calls", async () => {
    const { context, firstPath, firstSource } = await createDuplicateExportContext();
    const currentModule = context.modules.get(normalizeFilePath(firstPath));
    const jobName = 'step"\\quoted';
    currentModule?.localBindings.set("step", { kind: "job", name: jobName });

    const result = transform(`${firstSource}\nawait step.start();\n`, firstPath, context);

    expect(result).toContain(`execJobFunction(${JSON.stringify(jobName)}, undefined)`);
  });
});

describe("buildStartContext parse error handling", () => {
  test("warns instead of silently binding a syntactically invalid workflow file", async () => {
    using tmp = tempDir("build-start-context-parse-error-");
    const dir = tmp.dir;
    const brokenFile = path.join(dir, "broken.ts");
    const brokenSource = "this is not valid syntax &&&\n";
    writeFileSync(brokenFile, brokenSource);

    const warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    try {
      const { value: context, warnings } = await collectWarnings(() =>
        buildStartContext({ files: [brokenFile] }),
      );

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining(brokenFile), expect.anything());
      expect(context.modules.has(normalizeFilePath(brokenFile))).toBe(false);
      const errors = parseStartModule(brokenFile, brokenSource).errors ?? [];
      expect(errors).not.toEqual([]);
      expect(warnings).toEqual([
        {
          type: "workflowFileNotParsed",
          message: `Failed to parse workflow file ${brokenFile}: ${errors.join("; ")}`,
          context: { file: brokenFile, errors },
        },
      ]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  test("warns about a matched path it cannot read, and goes on without it", async () => {
    using tmp = tempDir("build-start-context-unreadable-");
    const unreadable = path.join(tmp.dir, "dir.ts");
    mkdirSync(unreadable);

    using warnSpy = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const { value: context, warnings } = await collectWarnings(() =>
      buildStartContext({ files: [unreadable] }),
    );

    expect(context.modules.size).toBe(0);
    expect(warnings).toEqual([
      {
        type: "workflowFileNotParsed",
        message: `Failed to process workflow file ${unreadable}: EISDIR: illegal operation on a directory, read`,
        context: { file: unreadable, errors: ["EISDIR: illegal operation on a directory, read"] },
      },
    ]);
    expect(warnSpy.mock.calls).toEqual([[warnings[0]?.message, { mode: "stream" }]]);
  });
});
