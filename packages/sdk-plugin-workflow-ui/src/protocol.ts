import type { CatalogWorkflow } from "./catalog-model";
import type { RunJob, RunRecord } from "./run-model";

export type CatalogState =
  | { status: "loading"; workflows: CatalogWorkflow[] }
  | { status: "ready"; workflows: CatalogWorkflow[] }
  | { status: "error"; workflows: CatalogWorkflow[]; error: string };

/** Events of `/events`, by name */
export interface PageEvents {
  state: { catalog: CatalogState; runs: RunRecord[] };
  catalog: CatalogState;
  run: RunRecord;
}

export type RunWorkerMessage =
  | { type: "started"; runId: string; executionId: string; workspaceId: string }
  | { type: "jobs"; jobs: RunJob[] }
  | {
      type: "finished";
      success: boolean;
      result: string;
      logs: string;
      error?: string | undefined;
      jobs: RunJob[];
    }
  | { type: "error"; message: string; suggestion?: string | undefined };

export type CatalogWorkerMessage =
  | { type: "catalog"; workflows: CatalogWorkflow[] }
  | { type: "error"; message: string };
