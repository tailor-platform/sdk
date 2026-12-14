import {
  selectionArgs,
  selectionEnv,
  type WorkspaceSelection,
} from "@tailor-platform/shared/workspace-selection";
import * as path from "pathe";
import { HISTORY_LIMIT } from "./history";
import { advancePhase, hasPendingRun, type RunFlags } from "./run-phase";
import type { RunEvent, RunHandle, RunInput } from "./run-types";
import type { SessionMessage } from "./stream";

export type SessionStatus = "idle" | "watching" | "stopped";

export type { SessionMessage };

interface SessionEntry {
  seq: number;
  at: string;
  message: SessionMessage;
}

/** Where a run would go now: the selected workspace, or why there is none. */
export type SessionTarget = { workspace: string } | { noWorkspaceReason: string };

export type SessionEvent =
  | { type: "reset" }
  | ({ type: "target" } & SessionTarget)
  | { type: "status"; status: SessionStatus; running: boolean; reason?: string }
  | { type: "entry"; entry: SessionEntry };

export interface SessionSnapshot {
  status: SessionStatus;
  running: boolean;
  latestRun?: SessionEntry & { message: Extract<SessionMessage, { type: "run" }> };
  reason?: string;
  workspace?: WorkspaceSelection;
  entries: SessionEntry[];
}

export interface SessionOptions {
  startRun: (input: RunInput) => RunHandle;
  file: string;
  runArgFile: string;
  getSelection: () => WorkspaceSelection;
  /** What to tell the user when no workspace is selected. */
  noWorkspaceReason: string;
  maxEntries?: number;
}

interface ActiveRun {
  /** Undefined while the run waits for the one it replaces to be gone */
  handle: RunHandle | undefined;
  /** Profile and workspace ID the run was started for, to see the selection move */
  target: string;
  workspace: WorkspaceSelection;
  phase: RunPhase;
}

function targetOf(selection: WorkspaceSelection): string {
  return JSON.stringify([selection.profile ?? null, selection.workspaceId ?? null]);
}

/** What the watch has said that still leaves a run to report back */
interface RunPhase extends RunFlags {
  /** The watch was started and has not begun its first run */
  booting: boolean;
}

const isBusy = (phase: RunPhase) => phase.booting || hasPendingRun(phase);

function describeWorkspace(selection: WorkspaceSelection): string {
  return selection.profile ?? selection.workspaceId ?? "no workspace";
}

/**
 * Own the one `function run --watch` process of the Function run tab, keep what it printed,
 * and tell whoever listens. The watch goes on whether or not a page is open.
 * @param options - How to start a run and which workspace to run against
 * @returns The session
 */
export function createRunSession(options: SessionOptions) {
  const maxEntries = options.maxEntries ?? HISTORY_LIMIT;
  const listeners = new Set<(event: SessionEvent) => void>();
  let entries: SessionEntry[] = [];
  let seq = 0;
  let status: SessionStatus = "idle";
  let running = false;
  let reason: string | undefined;
  let workspace: WorkspaceSelection | undefined;
  let active: ActiveRun | undefined;
  let latestRun: SessionSnapshot["latestRun"];
  const exiting = new Set<Promise<void>>();

  const emit = (event: SessionEvent) => {
    for (const listener of listeners) listener(event);
  };

  function setStatus(next: SessionStatus, why?: string, nowRunning = next === "watching") {
    status = next;
    running = nowRunning;
    reason = why;
    emit({ type: "status", status, running, ...(why === undefined ? {} : { reason: why }) });
  }

  function setRunning(next: boolean) {
    if (running === next) return;
    running = next;
    emit({ type: "status", status, running, ...(reason === undefined ? {} : { reason }) });
  }

  function record(message: SessionMessage): SessionEntry {
    const entry: SessionEntry = { seq: ++seq, at: new Date().toISOString(), message };
    entries = [...entries, entry].slice(-maxEntries);
    emit({ type: "entry", entry });
    return entry;
  }

  function applyEvent(run: ActiveRun, event: RunEvent) {
    const { phase } = run;
    switch (event.type) {
      case "ready":
        record({
          type: "note",
          text: `Ready! Running ${path.basename(options.file)} on every save.`,
        });
        return;
      case "scheduled":
      case "queued":
        break;
      case "started":
        phase.booting = false;
        break;
      case "finished": {
        const message = { type: "run" as const, record: event.record };
        latestRun = { ...record(message), message };
        phase.booting = false;
        break;
      }
      case "failed":
        record({ type: "failure", text: event.text });
        phase.booting = false;
        break;
      case "note":
        record({ type: "note", text: event.text });
        return;
      case "exit":
        return;
    }
    advancePhase(phase, event.type);
    setRunning(isBusy(phase));
  }

  function target(): SessionTarget {
    const selection = options.getSelection();
    return selectionArgs(selection).length === 0
      ? { noWorkspaceReason: options.noWorkspaceReason }
      : { workspace: describeWorkspace(selection) };
  }

  function awaitExit(handle: RunHandle) {
    exiting.add(handle.exited);
    void handle.exited.then(() => exiting.delete(handle.exited));
  }

  async function consume(run: ActiveRun, handle: RunHandle) {
    for await (const event of handle.events) {
      if (active !== run) return;
      if (event.type !== "exit") {
        applyEvent(run, event);
        continue;
      }
      const why = `The watch ended (exit code ${event.code ?? "none"}).`;
      active = undefined;
      awaitExit(handle);
      record({ type: "note", text: why });
      setStatus("stopped", why);
      return;
    }
  }

  function stopRun(why: string) {
    const run = active;
    if (run === undefined) return;
    active = undefined;
    if (run.handle !== undefined) {
      const { handle } = run;
      handle.stop();
      awaitExit(handle);
    }
    setStatus("stopped", why);
  }

  function launch(run: ActiveRun): { ok: true } | { ok: false; reason: string } {
    if (active !== run) return { ok: true };
    const { profile, workspaceId } = run.workspace;
    let handle: RunHandle;
    try {
      handle = options.startRun({
        file: options.file,
        argFile: options.runArgFile,
        workspace: profile === undefined ? { workspaceId } : { profile },
        env: selectionEnv(run.workspace),
      });
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      active = undefined;
      record({ type: "failure", text });
      setStatus("stopped", text);
      return { ok: false, reason: text };
    }
    run.handle = handle;
    void consume(run, handle);
    return { ok: true };
  }

  return {
    start(): { ok: true } | { ok: false; reason: string } {
      if (active !== undefined) return { ok: true };
      const selection = options.getSelection();
      if (selectionArgs(selection).length === 0)
        return { ok: false, reason: options.noWorkspaceReason };

      entries = [];
      latestRun = undefined;
      workspace = { ...selection };
      emit({ type: "reset" });
      const run: ActiveRun = {
        handle: undefined,
        target: targetOf(selection),
        workspace: { ...selection },
        phase: { booting: true, armed: false, inRun: false, queued: false },
      };
      active = run;
      setStatus("watching");
      if (exiting.size === 0) return launch(run);
      void Promise.all(exiting).then(() => launch(run));
      return { ok: true };
    },

    stop(): void {
      stopRun("Stopped.");
    },

    fail(text: string): void {
      record({ type: "failure", text });
      setStatus("stopped", text);
    },

    target,

    checkSelection(): void {
      emit({ type: "target", ...target() });
      const run = active;
      if (run === undefined) return;
      const next = options.getSelection();
      if (targetOf(next) === run.target) return;
      const change = `The selected workspace changed (${describeWorkspace(run.workspace)} to ${describeWorkspace(next)})`;
      stopRun(`${change}, so the watch was stopped.`);
      const restarted = this.start();
      if (restarted.ok) {
        record({
          type: "note",
          text: `${change}; the watch was restarted on ${describeWorkspace(next)}.`,
        });
        return;
      }
      const why = `${change}, so the watch was stopped. ${restarted.reason}`;
      record({ type: "note", text: why });
      setStatus("stopped", why);
    },

    watchSelection(subscribe: (listener: () => void) => () => void): () => void {
      return subscribe(() => this.checkSelection());
    },

    snapshot(): SessionSnapshot {
      return {
        status,
        running,
        ...(latestRun === undefined ? {} : { latestRun }),
        ...(reason === undefined ? {} : { reason }),
        ...(workspace === undefined ? {} : { workspace }),
        entries,
      };
    },

    subscribe(listener: (event: SessionEvent) => void): () => void {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    close(): void {
      stopRun("The server was shut down.");
    },

    /** Resolves once every watch that was stopped has exited. */
    async stopped(): Promise<void> {
      await Promise.all(exiting);
    },
  };
}
