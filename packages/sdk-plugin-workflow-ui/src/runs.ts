import { randomUUID } from "node:crypto";
import { parseJobArg } from "./arg";
import { applyRunEvent, isActive, newRun, type RunEvent, type RunRecord } from "./run-model";
import type { History } from "./history";
import type { WorkspaceSelection } from "@tailor-platform/shared/workspace-selection";
import type { Jsonifiable } from "type-fest";

export interface RunnerInput {
  file: string;
  job: string;
  arg?: Jsonifiable | undefined;
  profile?: string | undefined;
  workspaceId?: string | undefined;
}

type WithoutTime<T> = T extends unknown ? Omit<T, "now"> : never;

export type RunnerEvent = WithoutTime<RunEvent> | { type: "exit" };

interface Runner {
  /** Stops waiting for the run; the run itself keeps going */
  stop: () => void;
  exited: Promise<void>;
}

export type StartRunner = (input: RunnerInput, emit: (event: RunnerEvent) => void) => Runner;

interface RunRequest {
  workflow: string;
  job: string;
  file: string;
  argText: string;
}

type StartResult = { ok: true; id: string } | { ok: false; message: string };

export interface Runs {
  /** Newest first */
  list: () => RunRecord[];
  start: (request: RunRequest) => StartResult;
  stop: (id: string) => void;
  subscribe: (listener: (run: RunRecord) => void) => () => void;
  close: () => Promise<void>;
}

interface RunsOptions {
  history: History;
  startRunner: StartRunner;
  getSelection: () => WorkspaceSelection;
  onSelectionChange: (listener: () => void) => () => void;
  /** What to tell the user when no workspace is selected */
  noWorkspaceReason: string;
  now?: () => string;
  createId?: () => string;
  onError?: (error: unknown) => void;
}

/**
 * Own the runs of the Workflow tab: start them, follow them and give up waiting for them.
 * @param options - Where runs are saved, how one is made and which workspace is selected
 * @returns The runs
 */
export function createRuns(options: RunsOptions): Runs {
  const now = options.now ?? (() => new Date().toISOString());
  const createId = options.createId ?? randomUUID;
  const records = new Map(options.history.load().map((run) => [run.id, run]));
  const runners = new Map<string, Runner>();
  const listeners = new Set<(run: RunRecord) => void>();

  function publish(run: RunRecord) {
    records.set(run.id, run);
    try {
      options.history.save(run);
    } catch (error) {
      options.onError?.(error);
    }
    for (const listener of listeners) listener(run);
  }

  function apply(id: string, event: WithoutTime<RunEvent>) {
    const run = records.get(id);
    if (!run) return;
    const next = applyRunEvent(run, { ...event, now: now() });
    if (next !== run) publish(next);
  }

  function stop(id: string) {
    const run = records.get(id);
    if (!run || !isActive(run)) return;
    runners.get(id)?.stop();
    apply(id, { type: "stopped" });
  }

  const stopAll = () => {
    for (const id of runners.keys()) stop(id);
  };

  let selected = JSON.stringify(options.getSelection());
  const unsubscribe = options.onSelectionChange(() => {
    const next = JSON.stringify(options.getSelection());
    if (next === selected) return;
    selected = next;
    stopAll();
  });

  return {
    list: () => [...records.values()].toSorted((a, b) => b.startedAt.localeCompare(a.startedAt)),
    start: ({ workflow, job, file, argText }) => {
      const arg = parseJobArg(argText);
      if (!arg.ok) return arg;
      const { profile, workspaceId } = options.getSelection();
      if (!profile && !workspaceId) return { ok: false, message: options.noWorkspaceReason };
      const id = createId();
      publish(newRun({ id, workflow, job, argText, profile, now: now() }));
      let runner: Runner;
      try {
        runner = options.startRunner(
          {
            file,
            job,
            ...(arg.value === undefined ? {} : { arg: arg.value }),
            ...(profile ? { profile } : {}),
            ...(workspaceId ? { workspaceId } : {}),
          },
          (event) => {
            if (event.type !== "exit") return apply(id, event);
            runners.delete(id);
            apply(id, { type: "error", message: "The run's worker ended unexpectedly." });
          },
        );
      } catch (error) {
        apply(id, {
          type: "error",
          message: error instanceof Error ? error.message : String(error),
        });
        return { ok: true, id };
      }
      runners.set(id, runner);
      return { ok: true, id };
    },
    stop,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => {
      unsubscribe();
      const pending = [...runners.values()];
      stopAll();
      listeners.clear();
      await Promise.all(pending.map((runner) => runner.exited));
    },
  };
}
