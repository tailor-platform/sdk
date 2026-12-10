import "@tailor-platform/app-shell/styles";
import dark from "@enlumine/html/themes/dark";
import light from "@enlumine/html/themes/light";
import json from "@enlumine/json";
import { Highlight } from "@enlumine/react";
import {
  browserThemeHost,
  followHostTheme,
  studioThemeCss,
} from "@tailor-platform/shared/studio-theme";
import {
  StrictMode,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject,
} from "react";
import { createRoot } from "react-dom/client";
import { locateArgPath, normalizeArg } from "../src/arg";
import { HISTORY_LIMIT, prependEntry } from "../src/history";
import { createSaver } from "../src/saver";
import { parseEventFrame, splitFrames } from "../src/stream";
import { parseArgumentErrors, parseTailorErrors, type TailorErrorItem } from "../src/tailor-errors";
import { scopeTheme } from "../src/theme";
import { Editor } from "./Editor";
import type { FunctionRunRecord } from "@tailor-platform/sdk/cli";
import "./style.css";

type EntryBody =
  | { type: "run"; record: FunctionRunRecord }
  | { type: "failure" | "note"; text: string };
type Entry = EntryBody & { id: number; at: string };

const themeCss = `${scopeTheme(light, ":root:not(.dark)")}${scopeTheme(dark, ".dark")}${studioThemeCss}`;

function useDarkTheme(): boolean {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains("dark"));
  useEffect(() => {
    const observer = new MutationObserver(() =>
      setDark(document.documentElement.classList.contains("dark")),
    );
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  return dark;
}

function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

function Code({ text, language }: { text: string; language: "json" | "plain" }) {
  return (
    <Highlight
      source={text}
      tokenizer={language === "json" ? json : null}
      className="studio-code"
    />
  );
}

const KINDS: Record<string, { label: string; color: string; icon: ReactNode }> = {
  resolver: {
    label: "Resolver",
    color: "var(--kind-resolver)",
    icon: <path d="M5.5 4.5L2 8l3.5 3.5M10.5 4.5L14 8l-3.5 3.5" />,
  },
  executor: {
    label: "Executor",
    color: "var(--kind-executor)",
    icon: <path d="M9 1.5L3.5 9H8l-1 5.5L12.5 7H8z" />,
  },
  "workflow-job": {
    label: "Workflow job",
    color: "var(--kind-workflow)",
    icon: (
      <>
        <rect x="1.5" y="2" width="5" height="4" rx="1" />
        <rect x="9.5" y="10" width="5" height="4" rx="1" />
        <path d="M4 6v2.5A1.5 1.5 0 0 0 5.5 10h4" />
      </>
    ),
  },
  plain: {
    label: "Function",
    color: "var(--muted-foreground)",
    icon: (
      <>
        <rect x="1.5" y="2.5" width="13" height="11" rx="1.5" />
        <path d="M4.5 6.5l2 1.5-2 1.5M8 10h3" />
      </>
    ),
  },
};

function KindBadge({ record }: { record: FunctionRunRecord }) {
  const kind = record.functionType === undefined ? undefined : KINDS[record.functionType];
  if (kind === undefined) return null;
  return (
    <>
      {record.functionName ? <span className="fr-function-name">{record.functionName}</span> : null}
      <span className="studio-kind fr-kind" style={{ "--tc": kind.color } as CSSProperties}>
        <svg
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          {kind.icon}
        </svg>
        {kind.label}
      </span>
    </>
  );
}

function formatTime(at: string): string {
  return new Date(at).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function RunCard({ record, at }: { record: FunctionRunRecord; at: string }) {
  const ok = record.success === true;
  const errors = ok ? [] : parseTailorErrors(record.error);
  const name = record.functionName ?? record.scriptName;
  return (
    <article className={`fr-run fr-run--${ok ? "ok" : "error"}`}>
      <header className="fr-run-head">
        <span className="fr-outcome">
          {ok ? (
            <Icon size={14}>
              <path d="M5 12.5l4.5 4.5L19 7.5" />
            </Icon>
          ) : (
            <Icon size={14}>
              <path d="M6 6l12 12M18 6L6 18" />
            </Icon>
          )}
          {ok ? "Succeeded" : "Failed"}
        </span>
        <time className="fr-run-time" dateTime={at}>
          {formatTime(at)}
        </time>
      </header>
      <div className="fr-run-id studio-mono">
        {record.executionId ? `${name} · execution ${record.executionId}` : name}
      </div>
      {errors.length > 0 ? (
        <ul className="studio-code fr-arg-errors">
          {errors.map((item, index) => (
            <li key={index}>
              {item.path.length > 0 ? `${item.path.join(".")}: ` : ""}
              {item.message}
            </li>
          ))}
        </ul>
      ) : record.error ? (
        <Code text={record.error} language="plain" />
      ) : null}
      {record.result ? <Code text={prettyJson(record.result)} language="json" /> : null}
      {record.logs?.trim() ? (
        <div className="fr-logs">
          <h3 className="studio-label">Logs</h3>
          <Code text={record.logs} language="plain" />
        </div>
      ) : null}
    </article>
  );
}

const DEFAULT_ARG_HEIGHT = 192;
const MIN_ARG_HEIGHT = 64;
const MIN_EDITOR_HEIGHT = 120;

function Splitter({
  height,
  onChange,
  pane,
}: {
  height: number;
  onChange: (height: number) => void;
  pane: RefObject<HTMLDivElement | null>;
}) {
  const maxHeight = () => {
    const editor = pane.current?.querySelector(".fr-editor")?.clientHeight ?? 0;
    return height + editor - MIN_EDITOR_HEIGHT;
  };
  const start = useRef<{ y: number; height: number; max: number } | null>(null);
  return (
    <div
      className="fr-splitter"
      role="separator"
      aria-orientation="horizontal"
      aria-label="Resize the argument"
      aria-valuenow={height}
      tabIndex={0}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = { y: event.clientY, height, max: maxHeight() };
      }}
      onPointerMove={(event) => {
        if (start.current === null) return;
        const next = start.current.height + start.current.y - event.clientY;
        onChange(Math.round(Math.max(MIN_ARG_HEIGHT, Math.min(next, start.current.max))));
      }}
      onPointerUp={() => {
        start.current = null;
      }}
      onPointerCancel={() => {
        start.current = null;
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        const next = height + (event.key === "ArrowUp" ? 24 : -24);
        onChange(Math.max(MIN_ARG_HEIGHT, Math.min(next, maxHeight())));
      }}
    />
  );
}

const RUNS_WIDTH_KEY = "tailor-studio:function-run:runs-width";
const DEFAULT_RUNS_WIDTH = 380;
const MIN_RUNS_WIDTH = 280;
const MIN_LEFT_WIDTH = 360;

function storedRunsWidth(): number {
  try {
    const width = Number(localStorage.getItem(RUNS_WIDTH_KEY));
    return width >= MIN_RUNS_WIDTH ? width : DEFAULT_RUNS_WIDTH;
  } catch {
    return DEFAULT_RUNS_WIDTH;
  }
}

function storeRunsWidth(width: number) {
  try {
    localStorage.setItem(RUNS_WIDTH_KEY, String(width));
  } catch {
    // Storage may be unavailable; the width then lasts only for this page.
  }
}

function useAvailableWidth(main: RefObject<HTMLDivElement | null>): number {
  const [available, setAvailable] = useState(Number.POSITIVE_INFINITY);
  useEffect(() => {
    const el = main.current;
    if (!el) return;
    const measure = () =>
      setAvailable(Math.max(MIN_RUNS_WIDTH, el.clientWidth - 1 - MIN_LEFT_WIDTH));
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [main]);
  return available;
}

function ColumnSplitter({
  width,
  onChange,
  main,
}: {
  width: number;
  onChange: (width: number) => void;
  main: RefObject<HTMLDivElement | null>;
}) {
  const max = useAvailableWidth(main);
  const shown = Math.min(width, max);
  const clamp = (next: number) => Math.round(Math.max(MIN_RUNS_WIDTH, Math.min(next, max)));
  const start = useRef<{ x: number; width: number } | null>(null);
  return (
    <div
      className="fr-column-splitter"
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize the runs"
      aria-valuenow={shown}
      aria-valuemin={MIN_RUNS_WIDTH}
      aria-valuemax={Number.isFinite(max) ? max : undefined}
      tabIndex={0}
      onPointerDown={(event) => {
        event.currentTarget.setPointerCapture(event.pointerId);
        start.current = { x: event.clientX, width: shown };
      }}
      onPointerMove={(event) => {
        if (start.current === null) return;
        onChange(clamp(start.current.width + start.current.x - event.clientX));
      }}
      onPointerUp={() => {
        start.current = null;
      }}
      onPointerCancel={() => {
        start.current = null;
      }}
      onDoubleClick={() => onChange(DEFAULT_RUNS_WIDTH)}
      onKeyDown={(event) => {
        const next =
          event.key === "ArrowLeft"
            ? shown + 24
            : event.key === "ArrowRight"
              ? shown - 24
              : event.key === "Home"
                ? MIN_RUNS_WIDTH
                : event.key === "End"
                  ? max
                  : undefined;
        if (next === undefined) return;
        event.preventDefault();
        onChange(clamp(next));
      }}
    />
  );
}

interface Paths {
  file: string;
  argFile: string;
  resultFile?: string;
  absolute?: { file: string; argFile: string; resultFile?: string };
}

interface ServerState extends Paths, Target {
  code: string;
  arg: string;
  status: Status;
  running?: boolean;
  reason?: string;
}

interface Target {
  workspace?: string;
  noWorkspaceReason?: string;
}

type Status = "idle" | "watching" | "stopped";

async function readEvents(
  signal: AbortSignal,
  onEvent: (event: string, data: unknown) => void,
): Promise<void> {
  const response = await fetch("events", { signal });
  if (!response.ok || !response.body) throw new Error(`events: ${response.status}`);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return;
    const { frames, rest } = splitFrames(buffer + value);
    buffer = rest;
    for (const frame of frames) {
      const { event, data } = parseEventFrame(frame);
      onEvent(event, JSON.parse(data));
    }
  }
}

function Icon({ children, size = 14 }: { children: ReactNode; size?: number }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {children}
    </svg>
  );
}

function PathWithCopy({
  shown,
  copied: text,
  label,
}: {
  shown: string;
  copied: string;
  label: string;
}) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  if (shown === "") return <span className="fr-path" />;
  const finish = (outcome: "copied" | "failed") => {
    setResult(outcome);
    setTimeout(() => setResult(null), 1500);
  };
  return (
    <>
      <code className="studio-path fr-path" title={text}>
        {shown}
      </code>
      <button
        type="button"
        className="fr-copy"
        data-result={result ?? undefined}
        title={result === "copied" ? "Copied" : result === "failed" ? "Copy failed" : text}
        aria-label={`Copy the path of the ${label}`}
        onClick={() => {
          navigator.clipboard.writeText(text).then(
            () => finish("copied"),
            () => finish("failed"),
          );
        }}
      >
        {result === "copied" ? (
          <Icon size={14}>
            <path d="M5 12l5 5L20 7" />
          </Icon>
        ) : result === "failed" ? (
          <Icon size={14}>
            <path d="M6 6l12 12M18 6L6 18" />
          </Icon>
        ) : (
          <Icon size={14}>
            <rect x="9" y="9" width="11" height="11" rx="2" />
            <path d="M5 15V6a2 2 0 0 1 2-2h9" />
          </Icon>
        )}
      </button>
    </>
  );
}

const PAGE_ID = crypto.randomUUID();

async function putFile(field: "code" | "arg", text: string): Promise<void> {
  const response = await fetch("file", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ [field]: text, origin: PAGE_ID }),
  });
  if (!response.ok) {
    throw new Error((await response.text()).trim() || `Request failed (${response.status})`);
  }
}

function App() {
  const [code, setCode] = useState("");
  const [arg, setArg] = useState("");
  const [loaded, setLoaded] = useState(false);
  const [paths, setPaths] = useState<Paths>({ file: "", argFile: "" });
  const [status, setStatus] = useState<Status>("idle");
  const [running, setRunning] = useState(false);
  const [reason, setReason] = useState<string | undefined>();
  const [target, setTarget] = useState<Target>({});
  const [argHeight, setArgHeight] = useState(DEFAULT_ARG_HEIGHT);
  const [runsWidth, setRunsWidth] = useState(storedRunsWidth);
  const mainPane = useRef<HTMLDivElement>(null);
  const resizeRuns = (width: number) => {
    setRunsWidth(width);
    storeRunsWidth(width);
  };
  const [entries, setEntries] = useState<Entry[]>([]);
  const [argErrors, setArgErrors] = useState<TailorErrorItem[]>([]);
  const leftPane = useRef<HTMLDivElement | null>(null);
  const [saveError, setSaveError] = useState<string | undefined>();
  const saver = useMemo(() => createSaver({ write: putFile, onError: setSaveError }), []);
  const localId = useRef(0);
  const dark = useDarkTheme();

  useEffect(() => followHostTheme(browserThemeHost(window)), []);

  useEffect(() => {
    const abort = new AbortController();
    const handle = (event: string, data: unknown) => {
      if (event === "state") {
        const state = data as ServerState;
        const keptCode = saver.setServer("code", state.code, {
          keepEdit: true,
          source: state.absolute?.file ?? state.file,
        });
        const keptArg = saver.setServer("arg", state.arg, {
          keepEdit: true,
          source: state.absolute?.argFile ?? state.argFile,
        });
        if (!keptCode) setCode(state.code);
        if (!keptArg) setArg(state.arg);
        setPaths({
          file: state.file,
          argFile: state.argFile,
          resultFile: state.resultFile,
          absolute: state.absolute,
        });
        setStatus(state.status);
        setRunning(state.running === true);
        setReason(state.reason);
        setTarget({ workspace: state.workspace, noWorkspaceReason: state.noWorkspaceReason });
        setEntries([]);
        setArgErrors([]);
        setLoaded(true);
      } else if (event === "reset") {
        setEntries([]);
        setArgErrors([]);
      } else if (event === "status") {
        const next = data as { status: Status; running?: boolean; reason?: string };
        setStatus(next.status);
        setRunning(next.running === true);
        setReason(next.reason);
      } else if (event === "target") {
        setTarget(data as Target);
      } else if (event === "entry") {
        const { seq, at, message } = data as { seq: number; at: string; message: EntryBody };
        setEntries((current) => prependEntry(current, { ...message, id: seq, at }, HISTORY_LIMIT));
        if (message.type === "run") setArgErrors(parseArgumentErrors(message.record.error));
      } else if (event === "file") {
        const change = data as { code?: string; arg?: string; origin?: string };
        if (change.origin === PAGE_ID) return;
        if (change.code !== undefined) {
          saver.setServer("code", change.code);
          setCode(change.code);
        }
        if (change.arg !== undefined) {
          saver.setServer("arg", change.arg);
          setArg(change.arg);
          setArgErrors([]);
        }
      }
    };
    void (async () => {
      while (!abort.signal.aborted) {
        try {
          await readEvents(abort.signal, handle);
        } catch {
          // reconnect below
        }
        if (!abort.signal.aborted) await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    })();
    return () => abort.abort();
  }, []);

  const argValid = normalizeArg(arg) !== undefined;
  const argDiagnostics = useMemo(
    () =>
      argErrors.flatMap((item) => {
        const range = locateArgPath(arg, item.path);
        if (range === undefined) return [];
        const where = item.path.length > 0 ? `${item.path.join(".")}: ` : "";
        return [{ ...range, severity: "error" as const, message: `${where}${item.message}` }];
      }),
    [argErrors, arg],
  );

  useEffect(() => {
    if (loaded) saver.edit("code", code);
  }, [code, loaded, saver]);

  useEffect(() => {
    if (loaded) saver.edit("arg", arg, argValid);
  }, [arg, argValid, loaded, saver]);

  async function start() {
    const notSaved = await saver.flush();
    if (notSaved !== undefined) {
      const text = `Not started: the latest edit was not saved (${notSaved}).`;
      setEntries((current) =>
        prependEntry(
          current,
          { type: "failure", text, id: --localId.current, at: new Date().toISOString() },
          HISTORY_LIMIT,
        ),
      );
      return;
    }
    const response = await fetch("start", { method: "POST" });
    if (!response.ok) {
      const text = (await response.text()).trim() || "Request failed";
      setEntries((current) =>
        prependEntry(
          current,
          { type: "failure", text, id: --localId.current, at: new Date().toISOString() },
          HISTORY_LIMIT,
        ),
      );
    }
  }

  function stop() {
    void fetch("stop", { method: "POST" });
  }

  const watching = status === "watching";
  const latestRun = entries.find((entry) => entry.type === "run");
  const blocked = !watching && target.noWorkspaceReason !== undefined;
  const stateLabel = running
    ? "Running"
    : watching
      ? "Watching"
      : status === "stopped"
        ? "Stopped"
        : "Idle";
  const stateDetail = blocked
    ? target.noWorkspaceReason
    : status === "stopped" && reason !== undefined && reason.replace(/\.$/, "") !== stateLabel
      ? reason
      : undefined;
  const watchLabel =
    watching && !running ? `${stateLabel} · runs again on each change` : stateLabel;
  return (
    <form
      className="studio-page"
      onSubmit={(event) => {
        event.preventDefault();
        if (!blocked && !watching) void start();
      }}
    >
      <style>{themeCss}</style>
      <header className="studio-page-header">
        <div className="studio-page-heading">
          <h1 className="studio-page-title">Function run</h1>
          <p className="studio-page-meta" title={target.workspace}>
            {target.workspace === undefined ? "No workspace" : `Runs on ${target.workspace}`}
          </p>
          {latestRun?.type === "run" ? <KindBadge record={latestRun.record} /> : null}
        </div>
        <span className="studio-spacer" />
        <div
          className="fr-watch"
          role="status"
          data-state={running ? "running" : watching ? "watching" : "off"}
        >
          <span className="fr-watch-dot" aria-hidden="true" />
          <span className="fr-watch-label">{watchLabel}</span>
          {stateDetail === undefined ? null : (
            <span className="fr-watch-detail" id="fr-status-detail" title={stateDetail}>
              · {stateDetail}
            </span>
          )}
        </div>
        <button type="button" className="studio-button" disabled={!watching} onClick={stop}>
          Stop
        </button>
      </header>
      <div className="fr-body">
        {saveError === undefined ? null : (
          <div className="fr-save-error" role="alert">
            Not saved: {saveError}. It is tried again on the next edit and when you press Run.
          </div>
        )}
        <div
          className="fr-main"
          ref={mainPane}
          style={{ "--fr-runs-width": `${runsWidth}px` } as CSSProperties}
        >
          <div className="fr-left" ref={leftPane}>
            <div className="fr-panel-head">
              <h2 className="studio-label">Function</h2>
              <PathWithCopy
                shown={paths.file}
                copied={paths.absolute?.file ?? paths.file}
                label="function"
              />
            </div>
            <div className="fr-editor">
              <Editor value={code} onChange={setCode} dark={dark} label="Function" typescript />
            </div>
            <Splitter height={argHeight} onChange={setArgHeight} pane={leftPane} />
            <div className="fr-panel-head fr-panel-head--noted" id="argument-label">
              <h2 className="studio-label">
                Argument <span className="fr-label-note">· JSON5</span>
              </h2>
              <PathWithCopy
                shown={paths.argFile}
                copied={paths.absolute?.argFile ?? paths.argFile}
                label="argument"
              />
            </div>
            <div className="fr-argument" style={{ height: argHeight }}>
              <Editor
                value={arg}
                onChange={(next) => {
                  setArg(next);
                  setArgErrors([]);
                }}
                dark={dark}
                label="Argument"
                placeholder="{a: 1, b: 2}"
                diagnostics={argDiagnostics}
                invalid={!argValid || argErrors.length > 0}
              />
            </div>
            <div className="fr-bar">
              {argValid ? (
                <p className="fr-hint">
                  While watching, it runs again each time the function or its argument changes.
                </p>
              ) : (
                <p className="fr-invalid" role="alert">
                  Not valid JSON5. The last valid argument stays in use.
                </p>
              )}
            </div>
          </div>
          <ColumnSplitter width={runsWidth} onChange={resizeRuns} main={mainPane} />
          <section className="fr-runs" aria-labelledby="fr-runs-title">
            <div className="fr-panel-head">
              <h2 className="studio-label" id="fr-runs-title">
                Runs
              </h2>
              <PathWithCopy
                shown={paths.resultFile ?? ""}
                copied={paths.absolute?.resultFile ?? paths.resultFile ?? ""}
                label="result file"
              />
              <button
                type="submit"
                className="studio-button studio-button--primary"
                disabled={!loaded || blocked || watching}
                aria-describedby={blocked ? "fr-status-detail" : undefined}
              >
                Run and watch
              </button>
            </div>
            <div className="fr-output" aria-busy={running}>
              {entries.length === 0 ? (
                <p className="fr-empty">
                  No runs yet. Each run of the function shows up here, newest first.
                </p>
              ) : null}
              {entries.map((entry) =>
                entry.type === "run" ? (
                  <RunCard key={entry.id} record={entry.record} at={entry.at} />
                ) : (
                  <div key={entry.id} className="fr-entry">
                    <div
                      role={entry.type === "failure" ? "alert" : "status"}
                      className={`studio-notice studio-notice--${entry.type === "failure" ? "error" : "info"} fr-notice`}
                    >
                      {entry.text}
                    </div>
                  </div>
                ),
              )}
            </div>
          </section>
        </div>
      </div>
    </form>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
