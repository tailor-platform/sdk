import { useEffect, useState } from "react";
import type { CatalogState, PageEvents } from "../src/protocol";
import type { RunRecord } from "../src/run-model";

export interface Store {
  catalog: CatalogState;
  runs: RunRecord[];
  /** Whether the page hears from the server */
  connected: boolean;
}

/**
 * Follow the workflows and runs of the server.
 * @returns What the server has sent so far
 */
export function useStore(): Store {
  const [store, setStore] = useState<Store>({
    catalog: { status: "loading", workflows: [] },
    runs: [],
    connected: false,
  });
  useEffect(() => {
    const events = new EventSource("events");
    const on = <K extends keyof PageEvents>(name: K, handle: (data: PageEvents[K]) => void) =>
      events.addEventListener(name, (event) =>
        handle(JSON.parse((event as MessageEvent<string>).data) as PageEvents[K]),
      );
    on("state", ({ catalog, runs }) => setStore({ catalog, runs, connected: true }));
    on("catalog", (catalog) => setStore((previous) => ({ ...previous, catalog })));
    on("run", (run) =>
      setStore((previous) => ({
        ...previous,
        runs: [run, ...previous.runs.filter((other) => other.id !== run.id)].toSorted((a, b) =>
          b.startedAt.localeCompare(a.startedAt),
        ),
      })),
    );
    events.addEventListener("error", () =>
      setStore((previous) => ({ ...previous, connected: false })),
    );
    return () => events.close();
  }, []);
  return store;
}
