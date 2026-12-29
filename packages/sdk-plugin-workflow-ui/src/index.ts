import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { logger } from "@tailor-platform/sdk/cli";
import * as path from "pathe";
import { createWorkflowHandler, type WorkflowHandler } from "./handler";
import { createHistory } from "./history";
import { createRuns } from "./runs";
import { createWorkerRunner, loadCatalogInWorker } from "./workers";
import type { WorkspaceSelection } from "@tailor-platform/shared/workspace-selection";

export type { WorkflowHandler } from "./handler";

const PAGE_FILE = fileURLToPath(new URL("./client/index.html", import.meta.url));

export interface WorkflowUiOptions {
  projectDir: string;
  getSelection: () => WorkspaceSelection;
  onSelectionChange: (listener: () => void) => () => void;
  /** What to tell the user when no workspace is selected */
  noWorkspaceReason: string;
}

export interface WorkflowUi {
  handler: WorkflowHandler;
  /** Stops waiting for the runs; the runs themselves keep going */
  close: () => Promise<void>;
}

/**
 * Set up the Workflow tab: the runs it owns and the handler that serves its page.
 * @param options - The project and the selected workspace
 * @returns The handler and a function that shuts it down
 */
export function createWorkflowUi(options: WorkflowUiOptions): WorkflowUi {
  const studioDir = path.join(options.projectDir, ".tailor", "studio");
  const runs = createRuns({
    history: createHistory(path.join(studioDir, "workflow-runs")),
    startRunner: createWorkerRunner(path.join(studioDir, "build")),
    getSelection: options.getSelection,
    onSelectionChange: options.onSelectionChange,
    noWorkspaceReason: options.noWorkspaceReason,
    onError: (error) =>
      logger.warn(
        `Could not save a workflow run: ${error instanceof Error ? error.message : String(error)}`,
      ),
  });
  const handler = createWorkflowHandler({
    runs,
    loadCatalog: loadCatalogInWorker,
    projectDir: options.projectDir,
    loadPage: () => readFile(PAGE_FILE, "utf8"),
    assetsDir: path.join(path.dirname(PAGE_FILE), "assets"),
  });
  return {
    handler,
    close: async () => {
      handler.close();
      await runs.close();
    },
  };
}
