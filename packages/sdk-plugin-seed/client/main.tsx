import { createStudioClient } from "@lines-db/studio/client";
import {
  StudioAddRowButton,
  StudioDataGrid,
  StudioDeleteSelectedButton,
  StudioNewRecordDialog,
  StudioNotifications,
  StudioProvider,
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
import { RotateCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { createRoot } from "react-dom/client";
import type { SeedApplyResponse, SeedApplyTarget, SeedSession } from "../src/ui";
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

type ApplyPhase =
  | { name: "closed" }
  | { name: "confirm"; pinned: SeedApplyTarget }
  | { name: "running"; pinned: SeedApplyTarget }
  | { name: "done"; result: SeedApplyResponse | { message: string } };

const RELOAD_LABEL = "Reload from the files";

function HeaderReload({ slot }: { slot: HTMLElement | null }) {
  const { reload } = useStudioActions();
  const access = useStudioState().capabilities.reload;
  return (
    slot &&
    createPortal(
      <button
        type="button"
        className="studio-button icon-button"
        aria-label={RELOAD_LABEL}
        title={access.allowed ? RELOAD_LABEL : access.reason}
        disabled={!access.allowed}
        onClick={() => void reload()}
      >
        <RotateCw />
      </button>,
      slot,
    )
  );
}

function ApplyControl({
  slot,
  dataset,
  datasetTitle,
  token,
  loading,
}: {
  slot: HTMLElement | null;
  dataset: string;
  datasetTitle: string;
  token: string;
  loading: boolean;
}) {
  const { dirty, saving } = useStudioState();
  const [target, setTarget] = useState<SeedApplyTarget>();
  const [phase, setPhase] = useState<ApplyPhase>({ name: "closed" });
  const [typed, setTyped] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);

  const refresh = useCallback(async () => {
    const response = await fetch("./apply");
    let next: SeedApplyTarget;
    if (response.ok) {
      next = (await response.json()) as SeedApplyTarget;
    } else {
      const { message } = (await response.json()) as { message?: string };
      next = {
        canApply: false,
        truncates: false,
        noBase: false,
        reason: message ?? "The selected profile could not be checked.",
      };
    }
    setTarget(next);
    return next;
  }, []);

  useEffect(() => {
    void refresh().catch(() => {});
    const timer = window.setInterval(() => void refresh().catch(() => {}), 3000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    if (phase.name === "closed") {
      if (element.open) element.close();
    } else if (!element.open) {
      element.showModal();
    }
  }, [phase.name]);

  const blocked = !target
    ? "Checking the selected profile…"
    : !target.canApply
      ? target.reason
      : loading
        ? "Loading seed data…"
        : dirty
          ? "Save your changes first: Apply sends what is saved."
          : saving
            ? "Saving…"
            : undefined;
  const pinned = phase.name === "confirm" || phase.name === "running" ? phase.pinned : undefined;
  const needsTyping = pinned?.truncates === true;
  const confirmed = !needsTyping || typed === pinned?.profile;

  const open = async () => {
    const current = await refresh();
    if (!current.canApply) return;
    setTyped("");
    setPhase({ name: "confirm", pinned: current });
  };

  const apply = async () => {
    if (phase.name !== "confirm" || !phase.pinned.profile) return;
    const { pinned: confirmedTarget } = phase;
    setPhase({ name: "running", pinned: confirmedTarget });
    try {
      const response = await fetch("./apply", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          dataset,
          profile: confirmedTarget.profile,
          workspaceId: confirmedTarget.workspaceId,
          token,
        }),
      });
      const body = (await response.json()) as SeedApplyResponse | { message: string };
      setPhase({ name: "done", result: body });
    } catch (error) {
      setPhase({
        name: "done",
        result: { message: error instanceof Error ? error.message : String(error) },
      });
    }
  };

  if (!slot) return null;
  const result = phase.name === "done" ? phase.result : undefined;
  return createPortal(
    <>
      <span className="studio-pill seed-apply-target" title={blocked ?? target?.workspaceId}>
        {blocked ?? `Apply to ${target?.profile}`}
      </span>
      <button
        type="button"
        className="studio-button studio-button--primary"
        disabled={blocked !== undefined}
        onClick={() => void open()}
      >
        Apply
      </button>
      <dialog
        ref={dialog}
        className="seed-apply-dialog"
        aria-label="Apply seed data"
        onCancel={(event) => {
          if (phase.name === "running") event.preventDefault();
          else setPhase({ name: "closed" });
        }}
      >
        {phase.name === "confirm" && (
          <>
            <h2>
              Apply {datasetTitle} to {phase.pinned.profile}?
            </h2>
            <p className="studio-mono">Workspace {phase.pinned.workspaceId}</p>
            <p>
              {dataset === "base"
                ? "Applies the saved base seed data."
                : phase.pinned.noBase
                  ? `Applies the saved "${datasetTitle}" dataset only.`
                  : `Applies the saved base seed data and the "${datasetTitle}" dataset.`}
            </p>
            {needsTyping && (
              <div role="alert" className="studio-notice studio-notice--warn">
                <div>
                  <b>This apply empties the target tables first</b>
                  <p>
                    The seed configuration sets <code>defaults.truncate</code> to true. Type{" "}
                    <b>{phase.pinned.profile}</b> to confirm.
                  </p>
                  <input
                    className="studio-input"
                    aria-label="Profile name"
                    value={typed}
                    onChange={(event) => setTyped(event.target.value)}
                  />
                </div>
              </div>
            )}
            <div className="seed-apply-actions">
              <button
                type="button"
                className="studio-button"
                onClick={() => setPhase({ name: "closed" })}
              >
                Cancel
              </button>
              <button
                type="button"
                className="studio-button studio-button--primary"
                disabled={!confirmed || loading || dirty || saving}
                onClick={() => void apply()}
              >
                Apply
              </button>
            </div>
          </>
        )}
        {phase.name === "running" && (
          <div role="status">
            <h2>Applying to {phase.pinned.profile}…</h2>
            <p>This can take a while. Keep this page open.</p>
          </div>
        )}
        {result && (
          <>
            <div
              role="alert"
              className={`studio-notice studio-notice--${"success" in result && result.success ? "ok" : "error"}`}
            >
              <div>
                <b>
                  {"success" in result
                    ? result.success
                      ? "Applied"
                      : result.stage === "validate"
                        ? "Not applied: the seed data failed validation"
                        : `Apply failed (exit code ${result.exitCode ?? "none"})`
                    : "Could not apply"}
                </b>
                {"message" in result && <p>{result.message}</p>}
              </div>
            </div>
            {"output" in result && (
              <pre className="seed-apply-output" data-scroll="seed-apply-output">
                {result.output}
              </pre>
            )}
            <div className="seed-apply-actions">
              <button
                type="button"
                className="studio-button"
                onClick={() => setPhase({ name: "closed" })}
              >
                Close
              </button>
            </div>
          </>
        )}
      </dialog>
    </>,
    slot,
  );
}

function SeedFrame() {
  const [selection, setSelection] = useState({ dataset: "base" });
  const [session, setSession] = useState<
    SeedSession & { dataset: string; client: ReturnType<typeof createStudioClient> }
  >();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);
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
        <div className="seed-header-actions" ref={setActionSlot} />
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
              <ApplyControl
                slot={actionSlot}
                dataset={session.dataset}
                datasetTitle={
                  session.choices.find((choice) => choice.id === session.dataset)?.title ??
                  session.dataset
                }
                token={session.token}
                loading={loading}
              />
              <HeaderReload slot={actionSlot} />
              <aside className="seed-tables" aria-label="Seed tables">
                <StudioTableSearch className="seed-table-search" />
                <StudioTableList />
              </aside>
              <main className="seed-studio-main">
                <header className="seed-toolbar" role="group" aria-label="Table controls">
                  <label className="seed-dataset">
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
                  <StudioViewSwitch visibility="always" />
                  <StudioSchemaButton />
                </header>
                <div className="seed-body">
                  <div className="seed-content">
                    <div className="seed-toolbar" role="group" aria-label="Row controls">
                      <StudioRowFilter className="seed-row-filter" />
                      <StudioDeleteSelectedButton />
                      <span className="seed-spacer" />
                      <StudioAddRowButton />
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
