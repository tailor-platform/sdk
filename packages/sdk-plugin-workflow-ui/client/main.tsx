import {
  browserThemeHost,
  followHostTheme,
  studioThemeCss,
} from "@tailor-platform/shared/studio-theme";
import { StrictMode, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { parseJobArg } from "../src/arg";
import { INPUT_KEY, planGraph } from "../src/graph-model";
import { isActive, type RunRecord } from "../src/run-model";
import { formState, timelineEnd } from "../src/view-model";
import { JobDetail, RunSummary } from "./Inspector";
import { useStore } from "./store";
import { GraphView, graphOfRun, Status, Timeline } from "./views";
import type { CatalogWorkflow } from "../src/catalog-model";
import "./style.css";

type View = "timeline" | "graph";

async function post(path: string, body?: unknown): Promise<string | undefined> {
  try {
    const response = await fetch(path, {
      method: "POST",
      ...(body === undefined
        ? {}
        : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
    });
    return response.ok ? undefined : await response.text();
  } catch {
    return "The Studio server does not answer.";
  }
}

function readHash() {
  const params = new URLSearchParams(window.location.hash.slice(1));
  return {
    workflow: params.get("workflow") ?? undefined,
    run: params.get("run") ?? undefined,
  };
}

const shortTime = (value: string) =>
  new Date(value).toLocaleString(undefined, {
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });

function useHashState() {
  const [state, setState] = useState(readHash);
  useEffect(() => {
    const read = () => setState(readHash());
    window.addEventListener("hashchange", read);
    return () => window.removeEventListener("hashchange", read);
  }, []);
  const go = (workflow: string, run?: string) => {
    window.location.hash = new URLSearchParams({
      workflow,
      ...(run === undefined ? {} : { run }),
    }).toString();
  };
  return [state, go] as const;
}

function useNow(ticking: boolean): string {
  const [now, setNow] = useState(() => new Date().toISOString());
  useEffect(() => {
    setNow(new Date().toISOString());
    if (!ticking) return undefined;
    const timer = setInterval(() => setNow(new Date().toISOString()), 500);
    return () => clearInterval(timer);
  }, [ticking]);
  return now;
}

interface FormProps {
  workflow: CatalogWorkflow;
  job: string;
  argText: string;
  onJob: (job: string) => void;
  onArg: (text: string) => void;
  onStarted: (id: string) => void;
}

function RunForm({ workflow, job, argText, onJob, onArg, onStarted }: FormProps) {
  const [refusal, setRefusal] = useState<string>();
  const parsed = parseJobArg(argText);
  const problem = parsed.ok ? refusal : parsed.message;
  const run = async () => {
    setRefusal(undefined);
    const response = await fetch("run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ workflow: workflow.name, job, arg: argText }),
    }).catch(() => undefined);
    if (!response?.ok) {
      setRefusal((await response?.text()) ?? "The Studio server does not answer.");
      return;
    }
    onStarted(((await response.json()) as { id: string }).id);
  };
  return (
    <form
      className="run-form"
      onSubmit={(event) => {
        event.preventDefault();
        void run();
      }}
    >
      <div className="toolbar">
        <label className="studio-label" htmlFor="job">
          Start at
        </label>
        <select
          id="job"
          className="studio-input"
          value={job}
          onChange={(event) => onJob(event.target.value)}
        >
          {workflow.jobs.map((entry) => (
            <option key={entry.name} value={entry.name}>
              {entry.name === workflow.mainJob ? `${entry.name} (main)` : entry.name}
            </option>
          ))}
        </select>
        <span className="studio-spacer" />
        <button
          type="submit"
          className="studio-button studio-button--primary"
          disabled={!parsed.ok}
        >
          Run
        </button>
      </div>
      <textarea
        className="studio-input studio-mono"
        aria-label="Argument of the job, as JSON"
        placeholder='Argument as JSON, such as { "orderId": "1" }'
        rows={4}
        spellCheck={false}
        value={argText}
        onChange={(event) => {
          setRefusal(undefined);
          onArg(event.target.value);
        }}
      />
      <p className="problem" role="alert">
        {problem}
      </p>
    </form>
  );
}

function RunBar({ run }: { run: RunRecord | undefined }) {
  const [refusal, setRefusal] = useState<string>();
  return (
    <div className="run-bar">
      {run ? (
        <>
          <Status status={run.status} />
          <span className="job">{run.job}</span>
          <span className="time">{new Date(run.startedAt).toLocaleString()}</span>
        </>
      ) : (
        <span className="time">No run selected.</span>
      )}
      <span className="studio-spacer" />
      <span className="problem" role="alert">
        {refusal}
      </span>
      {run && isActive(run) ? (
        <button
          type="button"
          className="studio-button"
          onClick={() => void post("stop", { id: run.id }).then(setRefusal)}
        >
          Stop waiting
        </button>
      ) : null}
    </div>
  );
}

function App() {
  const { catalog, runs, connected } = useStore();
  const [hash, go] = useHashState();
  const [view, setView] = useState<View>("timeline");
  const [jobs, setJobs] = useState<Record<string, string>>({});
  const [args, setArgs] = useState<Record<string, string>>({});
  const [selected, setSelected] = useState<string>();

  useEffect(() => followHostTheme(browserThemeHost(window)), []);

  const workflow =
    catalog.workflows.find((entry) => entry.name === hash.workflow) ?? catalog.workflows[0];
  const history = runs.filter((run) => run.workflow === workflow?.name);
  const run = history.find((entry) => entry.id === hash.run);
  const now = useNow(run !== undefined && isActive(run));
  const form = workflow
    ? formState({ workflow, chosenJob: jobs[workflow.name], typed: args, run })
    : undefined;
  const detail = run?.jobs.find((entry) => entry.id === selected);

  return (
    <div className="page">
      <aside data-scroll="list">
        <div className="toolbar">
          <h2 className="studio-label">Workflows</h2>
          <span className="studio-spacer" />
          <button type="button" className="studio-button" onClick={() => void post("refresh")}>
            Reload
          </button>
        </div>
        <p className="note" role="status">
          {!connected
            ? "Connecting to Studio…"
            : catalog.status === "loading"
              ? "Reading the project…"
              : catalog.status === "error"
                ? catalog.error
                : catalog.workflows.length === 0
                  ? "This application has no workflow."
                  : ""}
        </p>
        <ul>
          {catalog.workflows.map((entry) => (
            <li key={entry.name}>
              <button
                type="button"
                className={entry.name === workflow?.name ? "item selected" : "item"}
                aria-current={entry.name === workflow?.name}
                onClick={() => {
                  setSelected(undefined);
                  go(entry.name);
                }}
              >
                {entry.name}
              </button>
            </li>
          ))}
        </ul>
        <h2 className="studio-label">Runs</h2>
        {history.length === 0 ? <p className="note">No run yet.</p> : null}
        <ul>
          {history.map((entry) => (
            <li key={entry.id}>
              <button
                type="button"
                className={entry.id === run?.id ? "item selected" : "item"}
                aria-current={entry.id === run?.id}
                onClick={() => {
                  setSelected(undefined);
                  setJobs((previous) => ({ ...previous, [entry.workflow]: entry.job }));
                  setArgs((previous) => ({
                    ...previous,
                    [`${entry.workflow}/${entry.job}`]: entry.argText,
                  }));
                  go(entry.workflow, entry.id);
                }}
              >
                <Status status={entry.status} />
                <span className="time">{shortTime(entry.startedAt)}</span>
              </button>
            </li>
          ))}
        </ul>
      </aside>
      <main>
        {workflow && form ? (
          <>
            <RunForm
              workflow={workflow}
              job={form.job}
              argText={form.argText}
              onJob={(name) => {
                setSelected(undefined);
                setJobs((previous) => ({ ...previous, [workflow.name]: name }));
                go(workflow.name);
              }}
              onArg={(text) => setArgs((previous) => ({ ...previous, [form.argKey]: text }))}
              onStarted={(id) => {
                setSelected(undefined);
                go(workflow.name, id);
              }}
            />
            <RunBar run={run} />
            <p className="note">
              Stopping before the run has started cancels it. Later it only stops waiting: the run
              goes on, and once it has ended, a <code>workflow run</code>, <code>deploy</code> or{" "}
              <code>workflow prune</code> on the same workspace removes what it left. Retry and
              concurrency policies of the workflow are not applied.
            </p>
            <div className="studio-segmented" role="group" aria-label="View of the run">
              {(["timeline", "graph"] as const).map((name) => (
                <button
                  type="button"
                  key={name}
                  aria-pressed={view === name}
                  onClick={() => setView(name)}
                >
                  {name === "timeline" ? "Timeline" : "Graph"}
                </button>
              ))}
            </div>
            <div className="view" data-scroll="view">
              {view === "timeline" ? (
                run ? (
                  <Timeline
                    run={run}
                    now={timelineEnd(run, now)}
                    selected={selected}
                    onSelect={setSelected}
                  />
                ) : (
                  <p className="empty">Run the job to see its timeline.</p>
                )
              ) : (
                <GraphView
                  graph={
                    run && run.jobs.length > 0 ? graphOfRun(run) : planGraph(workflow, form.job)
                  }
                  jobs={run?.jobs ?? []}
                  selected={selected}
                  onSelect={(key) => setSelected(key === INPUT_KEY ? undefined : key)}
                />
              )}
            </div>
          </>
        ) : null}
      </main>
      <section className="inspector" data-scroll="inspector" aria-label="Details">
        {run ? (
          <>
            <button
              type="button"
              className="studio-button"
              disabled={!detail}
              onClick={() => setSelected(undefined)}
            >
              Whole run
            </button>
            {detail ? (
              <JobDetail job={detail} isStart={!detail.position?.parentJobExecutionId} />
            ) : (
              <RunSummary run={run} />
            )}
          </>
        ) : (
          <p className="empty">Select a run to see what it returned.</p>
        )}
      </section>
    </div>
  );
}

const style = document.createElement("style");
style.textContent = studioThemeCss;
document.head.prepend(style);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
