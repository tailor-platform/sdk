import { listProfileInfos } from "@tailor-platform/sdk/cli";
import type { WorkspaceSelection } from "@tailor-platform/shared/workspace-selection";

export interface ProfileInfo {
  name: string;
  workspaceId: string;
}

export interface SelectionStore {
  load(): string | undefined;
  save(profile: string | null): void;
}

export interface WorkspaceContext {
  restore(): Promise<void>;
  selection(): WorkspaceSelection;
  select(profile: string | null): Promise<void>;
  describe(): Promise<{ profiles: ProfileInfo[]; selected: WorkspaceSelection }>;
  /** Call `listener` after every `select`; returns the function that stops it. */
  subscribe(listener: () => void): () => void;
}

export interface WorkspaceContextOptions {
  initialProfile?: string;
  listProfiles: () => Promise<ProfileInfo[]>;
  store?: SelectionStore;
  /** Called with what a listener threw; the other listeners still run. */
  onListenerError?: (error: unknown) => void;
}

/**
 * List the profiles of the Tailor CLI configuration.
 * @returns Profile names with their workspace IDs
 */
export async function listProfiles(): Promise<ProfileInfo[]> {
  const profiles = await listProfileInfos();
  return profiles.map(({ name, workspaceId }) => ({ name, workspaceId }));
}

export interface WatchProfileChangesOptions {
  intervalMs: number;
  /** Called with what a look at the profile list threw; the looking goes on. */
  onError?: (error: unknown) => void;
}

/**
 * Look at the profile list on an interval so that a profile moved to another workspace reaches
 * the listeners even when no browser asks for the context.
 * @param workspace - The context to refresh
 * @param options - Interval and error handler
 * @returns The function that stops the looking
 */
export function watchProfileChanges(
  workspace: Pick<WorkspaceContext, "describe">,
  options: WatchProfileChangesOptions,
): () => void {
  const timer = setInterval(() => {
    workspace.describe().catch((error: unknown) => options.onError?.(error));
  }, options.intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}

/**
 * Hold the profile / workspace every tab of the shell works against.
 * @param options - Startup selection and the profile source
 * @returns The shared selection
 */
export function createWorkspaceContext(options: WorkspaceContextOptions): WorkspaceContext {
  let selected: WorkspaceSelection = {};
  let revision = 0;
  let reads = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch (error) {
        options.onListenerError?.(error);
      }
    }
  };
  return {
    restore: async () => {
      const profiles = await options.listProfiles();
      if (options.initialProfile !== undefined) {
        const found = profiles.find((p) => p.name === options.initialProfile);
        if (!found) throw new Error(`Profile "${options.initialProfile}" not found`);
        selected = { profile: found.name, workspaceId: found.workspaceId };
        return;
      }
      const found = profiles.find((p) => p.name === options.store?.load());
      if (found) selected = { profile: found.name, workspaceId: found.workspaceId };
    },
    selection: () => ({ ...selected }),
    select: async (profile) => {
      const ticket = ++revision;
      if (profile === null) {
        selected = {};
        options.store?.save(null);
        notify();
        return;
      }
      const found = (await options.listProfiles()).find((p) => p.name === profile);
      if (!found) throw new Error(`Profile "${profile}" not found`);
      if (ticket !== revision) return;
      selected = { profile: found.name, workspaceId: found.workspaceId };
      options.store?.save(found.name);
      notify();
    },
    describe: async () => {
      const readTicket = ++reads;
      const selectionTicket = revision;
      const profiles = await options.listProfiles();
      const superseded = readTicket !== reads || selectionTicket !== revision;
      const current = superseded ? undefined : profiles.find((p) => p.name === selected.profile);
      if (current && current.workspaceId !== selected.workspaceId) {
        selected = { profile: current.name, workspaceId: current.workspaceId };
        notify();
      }
      return { profiles, selected: { ...selected } };
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
