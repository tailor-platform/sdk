import * as path from "pathe";
import { z } from "zod";
import { loadFilesWithIgnores } from "#/cli/services/file-loader";
import { logger, styles } from "#/cli/shared/logger";
import { importUserModule } from "#/cli/shared/user-modules";
import {
  assertUniqueDefinitionNames,
  atUserModule,
  definitionExportError,
  definitionInvalidError,
} from "#/cli/shared/validation-errors";
import { WorkflowJobSchema, WorkflowSchema } from "#/parser/service/workflow/index";
import { isSdkBranded } from "#/utils/brand";
import type { WorkflowServiceConfig } from "#/configure/config/types";
import type { Workflow } from "#/types/workflow.generated";

export interface CollectedJob {
  name: string;
  exportName: string;
  sourceFile: string;
  /** Explicit `publishEvents` from `createWorkflowJob`, when the job set one. */
  publishEvents?: boolean | undefined;
}

// Accepts any name, so a definition whose name a deploy rejects is still recognized as one.
export const AnyNameWorkflowJobSchema = WorkflowJobSchema.extend({ name: z.string() });
const AnyNameWorkflowSchema = WorkflowSchema.extend({
  name: z.string(),
  mainJob: AnyNameWorkflowJobSchema,
});

function stripRuntimeStart(workflow: unknown): unknown {
  if (
    !isSdkBranded(workflow, "workflow") ||
    workflow === null ||
    typeof workflow !== "object" ||
    !("start" in workflow)
  ) {
    return workflow;
  }
  const { start: _start, ...rest } = workflow as Record<string, unknown>;
  return rest;
}

interface WorkflowLoadResult {
  workflows: Record<string, Workflow>;
  workflowSources: Array<{ workflow: Workflow; sourceFile: string }>;
  jobs: CollectedJob[];
  fileCount: number;
}

export type WorkflowService = {
  readonly config: WorkflowServiceConfig;
  readonly workflows: Record<string, Workflow>;
  readonly workflowSources: ReadonlyArray<{ workflow: Workflow; sourceFile: string }>;
  readonly jobs: CollectedJob[];
  readonly fileCount: number;
  loadWorkflows: () => Promise<void>;
  printLoadedWorkflows: () => void;
};

/**
 * Parameters for creating a WorkflowService
 */
export interface CreateWorkflowServiceParams {
  /** The workflow service configuration */
  config: WorkflowServiceConfig;
  /** Directory the config's file patterns are resolved against */
  baseDir: string;
}

/**
 * Creates a new WorkflowService instance.
 * @param params - Parameters for creating the service
 * @returns A new WorkflowService instance
 */
export function createWorkflowService(params: CreateWorkflowServiceParams): WorkflowService {
  const { config, baseDir } = params;
  let workflows: Record<string, Workflow> = {};
  let workflowSources: Array<{ workflow: Workflow; sourceFile: string }> = [];
  let jobs: CollectedJob[] = [];
  let fileCount = 0;
  let loaded = false;

  return {
    config,
    get workflows() {
      return workflows;
    },
    get workflowSources() {
      return workflowSources;
    },
    get jobs() {
      return jobs;
    },
    get fileCount() {
      return fileCount;
    },
    loadWorkflows: async () => {
      if (loaded) {
        return;
      }
      const result = await loadAndCollectJobs(config, baseDir);
      workflows = result.workflows;
      workflowSources = result.workflowSources;
      jobs = result.jobs;
      fileCount = result.fileCount;
      loaded = true;
    },
    printLoadedWorkflows: () => {
      if (fileCount === 0) {
        return;
      }
      logger.newline();
      logger.log(`Found ${styles.highlight(fileCount.toString())} workflow files`);
      for (const { workflow, sourceFile } of workflowSources) {
        const relativePath = path.relative(process.cwd(), sourceFile);
        logger.debug(
          `Workflow: ${styles.successBright(`"${workflow.name}"`)} loaded from ${styles.path(relativePath)}`,
        );
      }
    },
  };
}

/**
 * Load workflow files and collect all jobs in a single pass.
 * Dependencies are detected at bundle time via AST analysis.
 * @param config - Workflow service configuration
 * @param baseDir - Directory the config's file patterns are resolved against
 * @returns Loaded workflows and collected jobs
 */
async function loadAndCollectJobs(
  config: WorkflowServiceConfig,
  baseDir: string,
): Promise<WorkflowLoadResult> {
  const workflows: Record<string, Workflow> = {};
  const workflowSources: Array<{ workflow: Workflow; sourceFile: string }> = [];
  const collectedJobs: CollectedJob[] = [];

  if (config.files.length === 0) {
    return {
      workflows,
      workflowSources,
      jobs: collectedJobs,
      fileCount: 0,
    };
  }

  const workflowFiles = loadFilesWithIgnores(config, baseDir);
  const fileCount = workflowFiles.length;

  // Load all files in parallel and collect jobs and workflows
  const loadResults = await Promise.all(
    workflowFiles.map(async (workflowFile) => {
      const { jobs, workflow } = await loadFileContent(workflowFile);
      return { workflowFile, jobs, workflow };
    }),
  );

  for (const { workflowFile, jobs, workflow } of loadResults) {
    if (workflow) {
      workflowSources.push({ workflow, sourceFile: workflowFile });
      workflows[workflowFile] = workflow;
    }

    collectedJobs.push(...jobs);
  }
  assertUniqueDefinitionNames({
    kind: "workflow-job",
    definitions: collectedJobs.map(({ name, sourceFile, exportName }) => ({
      name,
      file: sourceFile,
      exportName,
    })),
  });

  return {
    workflows,
    workflowSources,
    jobs: collectedJobs,
    fileCount,
  };
}

/**
 * Load a single file and extract jobs and workflow
 * @param filePath - Path to the workflow file
 * @returns Extracted jobs and workflow
 */
async function loadFileContent(filePath: string): Promise<{
  jobs: CollectedJob[];
  workflow: Workflow | null;
}> {
  const jobs: CollectedJob[] = [];
  let workflow: Workflow | null = null;

  try {
    const module = await importUserModule(filePath);

    for (const [exportName, exportValue] of Object.entries(module)) {
      // Check if it's a workflow (default export)
      if (exportName === "default") {
        const definition = stripRuntimeStart(exportValue);
        const workflowResult = WorkflowSchema.safeParse(definition);
        if (workflowResult.success) {
          workflow = workflowResult.data;
        } else if (
          isSdkBranded(exportValue, "workflow") ||
          AnyNameWorkflowSchema.safeParse(definition).success
        ) {
          throw definitionInvalidError({
            kind: "workflow",
            file: filePath,
            exportName,
            error: workflowResult.error,
          });
        } else if (isSdkBranded(exportValue, "workflow-job")) {
          throw definitionExportError({ kind: "workflow-job", file: filePath, exportName });
        }
        continue;
      }

      const jobResult = WorkflowJobSchema.safeParse(exportValue);
      if (jobResult.success) {
        jobs.push({
          name: jobResult.data.name,
          exportName,
          sourceFile: filePath,
          ...(jobResult.data.publishEvents !== undefined
            ? { publishEvents: jobResult.data.publishEvents }
            : {}),
        });
      } else if (
        isSdkBranded(exportValue, "workflow-job") ||
        AnyNameWorkflowJobSchema.safeParse(exportValue).success
      ) {
        throw definitionInvalidError({
          kind: "workflow-job",
          file: filePath,
          exportName,
          error: jobResult.error,
        });
      } else if (isSdkBranded(exportValue, "workflow")) {
        throw definitionExportError({ kind: "workflow", file: filePath, exportName });
      }
    }
  } catch (error) {
    const relativePath = path.relative(process.cwd(), filePath);
    logger.error(
      `${styles.error("Failed to load workflow from")} ${styles.errorBright(relativePath)}`,
    );
    throw atUserModule(error, filePath);
  }

  return { jobs, workflow };
}
