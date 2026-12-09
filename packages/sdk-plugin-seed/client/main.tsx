import { createStudioClient } from "@lines-db/studio/client";
import {
  StudioAddRowButton,
  StudioDataGrid,
  StudioDeleteSelectedButton,
  StudioNewRecordDialog,
  StudioNotifications,
  StudioProvider,
  StudioReloadButton,
  StudioRowCount,
  StudioRowFilter,
  StudioRowForm,
  StudioRowFormToggle,
  StudioSaveBar,
  StudioSchemaButton,
  StudioSchemaDialog,
  StudioTableList,
  StudioTableSearch,
  StudioTableTitle,
  StudioViewSwitch,
  useStudioActions,
  useStudioState,
} from "@lines-db/studio/ui";
import "@lines-db/studio/ui/style.css";
import {
  browserThemeHost,
  followHostTheme,
  studioThemeCss,
} from "@tailor-platform/shared/studio-theme";
import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { SeedSession } from "../src/ui";
import "./style.css";

followHostTheme(browserThemeHost(window));

function ShowBothValuesFirst() {
  const { availableViews } = useStudioState();
  const { setView } = useStudioActions();
  const applied = useRef(false);

  useEffect(() => {
    if (applied.current || availableViews.length < 2) return;
    applied.current = true;
    setView("both");
  }, [availableViews, setView]);

  return null;
}

function SeedFrame() {
  const [selection, setSelection] = useState({ dataset: "base" });
  const [session, setSession] = useState<
    SeedSession & { dataset: string; client: ReturnType<typeof createStudioClient> }
  >();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const datasetSelect = useRef<HTMLSelectElement>(null);
  const restoreDatasetFocus = useRef(false);

  useEffect(() => {
    if (!loading && restoreDatasetFocus.current) {
      datasetSelect.current?.focus();
      restoreDatasetFocus.current = false;
    }
  }, [loading]);

  useEffect(() => {
    const { dataset } = selection;
    const controller = new AbortController();
    setLoading(true);
    setError(undefined);
    void (async () => {
      const response = await fetch(`./session?dataset=${encodeURIComponent(dataset)}`, {
        signal: controller.signal,
      });
      if (!response.ok) {
        const body = (await response.json()) as { message: string };
        throw new Error(body.message);
      }
      const next = (await response.json()) as SeedSession;
      if (!controller.signal.aborted) {
        setSession({
          ...next,
          dataset,
          client: createStudioClient({ token: next.token, baseUrl: next.baseUrl }),
        });
      }
    })()
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [selection]);

  return (
    <div className="studio-page seed-page">
      <style>{studioThemeCss}</style>
      <header className="studio-page-header">
        <div className="studio-page-heading">
          <h1 className="studio-page-title">Seed</h1>
          <p className="studio-page-meta">Browse and edit local seed data</p>
        </div>
      </header>
      <section className="seed-workspace" aria-label="Seed editor" aria-busy={loading}>
        {error && (
          <div role="alert" className="studio-notice studio-notice--error seed-notice">
            <div>
              <b>Could not open seed data</b>
              <p>{error}</p>
            </div>
            <button type="button" className="studio-button" onClick={() => setError(undefined)}>
              Dismiss
            </button>
          </div>
        )}
        {loading && (
          <div role="status" className="seed-loading">
            Loading seed data…
          </div>
        )}
        {session && (
          <div className="seed-editor" inert={loading}>
            <StudioProvider client={session.client} className="seed-studio">
              <ShowBothValuesFirst />
              <aside className="seed-tables" aria-label="Seed tables">
                <StudioTableSearch className="seed-table-search" />
                <StudioTableList />
              </aside>
              <main className="seed-studio-main">
                <header className="seed-toolbar" role="group" aria-label="Table controls">
                  <label className="seed-dataset">
                    Dataset
                    <select
                      ref={datasetSelect}
                      className="studio-input"
                      aria-label="Dataset"
                      value={session.dataset}
                      onChange={(event) => {
                        const next = event.target.value;
                        if (
                          window.confirm("Switch datasets? Any unsaved changes will be discarded.")
                        ) {
                          restoreDatasetFocus.current = true;
                          setSelection({ dataset: next });
                        }
                      }}
                    >
                      {session.choices.map((choice) => (
                        <option key={choice.id} value={choice.id}>
                          {choice.title}
                        </option>
                      ))}
                    </select>
                  </label>
                  <StudioTableTitle className="studio-mono" />
                  <StudioRowCount />
                  <span className="seed-spacer" />
                  <StudioSchemaButton />
                  <StudioReloadButton />
                </header>
                <div className="seed-body">
                  <div className="seed-content">
                    <div className="seed-toolbar" role="group" aria-label="Row controls">
                      <StudioRowFilter className="seed-row-filter" />
                      <StudioAddRowButton />
                      <StudioDeleteSelectedButton />
                      <span className="seed-spacer" />
                      <StudioViewSwitch />
                      <StudioRowFormToggle />
                    </div>
                    <StudioNotifications className="seed-notifications" />
                    <div className="seed-workbench">
                      <StudioDataGrid />
                    </div>
                  </div>
                  <StudioRowForm presentation="inline" className="seed-row-form" />
                </div>
                <footer>
                  <StudioSaveBar />
                </footer>
              </main>
              <StudioSchemaDialog />
              <StudioNewRecordDialog />
            </StudioProvider>
          </div>
        )}
        {!session && !loading && (
          <div className="studio-empty seed-empty">
            <p>Generate seed data to browse and edit its tables.</p>
            <button
              type="button"
              className="studio-button"
              onClick={() => setSelection({ ...selection })}
            >
              Reload seed data
            </button>
          </div>
        )}
      </section>
      <footer className="studio-bottom-bar">
        <span>Local files</span>
        <span className="studio-spacer" />
        <span>Changes are validated when you save</span>
      </footer>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<SeedFrame />);
