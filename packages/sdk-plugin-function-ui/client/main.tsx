import "@tailor-platform/app-shell/styles";
import dark from "@enlumine/html/themes/dark";
import light from "@enlumine/html/themes/light";
import json from "@enlumine/json";
import { Highlight } from "@enlumine/react";
import { Button } from "@tailor-platform/app-shell";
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
  type ReactNode,
  type RefObject,
} from "react";
import { createRoot } from "react-dom/client";
import { locateArgPath, normalizeArg } from "../src/arg";
import { HISTORY_LIMIT, prependEntry } from "../src/history";
import { createSaver } from "../src/saver";
import { parseEventFrame, splitFrames } from "../src/stream";
import { parseArgumentErrors, type TailorErrorItem } from "../src/tailor-errors";
import { scopeTheme } from "../src/theme";
import { Editor } from "./Editor";
import type { FunctionRunRecord } from "@tailor-platform/sdk/cli";
import "./style.css";

type EntryBody =
  | { type: "run"; record: FunctionRunRecord }
  | { type: "failure" | "note"; text: string };
type Entry = EntryBody & { id: number };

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

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="studio-section">
      <h3>{title}</h3>
      {children}
    </section>
  );
}

function shortId(id: string): string {
  return id.length > 14 ? `${id.slice(0, 6)}…${id.slice(-4)}` : id;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function RunCard({ record }: { record: FunctionRunRecord }) {
  const ok = record.success === true;
  return (
    <article className="fr-run">
      <div className="studio-ident">
        <div className="studio-kind">
          <span className={`studio-state studio-state--${ok ? "ok" : "error"}`}>
            {ok ? "Succeeded" : "Failed"}
          </span>
          {record.functionType ? <span>· {capitalize(record.functionType)}</span> : null}
        </div>
        <div className="studio-name">{record.functionName ?? record.scriptName}</div>
        {record.executionId ? (
          <p className="studio-desc studio-mono" title={record.executionId}>
            exec {shortId(record.executionId)}
          </p>
        ) : null}
      </div>
      {record.error ? (
        <Section title="Error">
          <Code text={record.error} language="plain" />
        </Section>
      ) : null}
      {record.result ? (
        <Section title="Result">
          <Code text={prettyJson(record.result)} language="json" />
        </Section>
      ) : null}
      {record.logs?.trim() ? (
        <Section title="Logs">
          <Code text={record.logs} language="plain" />
        </Section>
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

interface Paths {
  file: string;
  argFile: string;
  resultFile?: string;
  absolute?: { file: string; argFile: string; resultFile?: string };
}

interface ServerState extends Paths {
  code: string;
  arg: string;
  status: Status;
  running?: boolean;
  reason?: string;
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

function Icon({ children }: { children: ReactNode }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="14"
      height="14"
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
  title,
  shown,
  copied: text,
  label,
}: {
  title: string;
  shown: string;
  copied: string;
  label: string;
}) {
  const [result, setResult] = useState<"copied" | "failed" | null>(null);
  if (shown === "") return <span className="fr-title">{title}</span>;
  const finish = (outcome: "copied" | "failed") => {
    setResult(outcome);
    setTimeout(() => setResult(null), 1500);
  };
  return (
    <>
      <span className="fr-title">
        {title}{" "}
        <code className="fr-path" title={text}>
          {shown}
        </code>
      </span>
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
          <Icon>
            <path d="M5 12l5 5L20 7" />
          </Icon>
        ) : result === "failed" ? (
          <Icon>
            <path d="M6 6l12 12M18 6L6 18" />
          </Icon>
        ) : (
          <Icon>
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
  const [argHeight, setArgHeight] = useState(DEFAULT_ARG_HEIGHT);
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
        setEntries([]);
        setArgErrors([]);
        setLoaded(true);
      } else if (event === "reset") {
        setEntries([]);
        setArgErrors([]);
      } else if (event === "status") {
        const next = data as { status: Status; running?: boolean };
        setStatus(next.status);
        setRunning(next.running === true);
      } else if (event === "entry") {
        const { seq, message } = data as { seq: number; message: EntryBody };
        setEntries((current) => prependEntry(current, { ...message, id: seq }, HISTORY_LIMIT));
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
        prependEntry(current, { type: "failure", text, id: --localId.current }, HISTORY_LIMIT),
      );
      return;
    }
    const response = await fetch("start", { method: "POST" });
    if (!response.ok) {
      const text = (await response.text()).trim() || "Request failed";
      setEntries((current) =>
        prependEntry(current, { type: "failure", text, id: --localId.current }, HISTORY_LIMIT),
      );
    }
  }

  function stop() {
    void fetch("stop", { method: "POST" });
  }

  const watching = status === "watching";
  return (
    <form
      className="studio-page"
      onSubmit={(event) => {
        event.preventDefault();
        void start();
      }}
    >
      <style>{themeCss}</style>
      <header className="studio-page-header">
        <div className="studio-page-heading">
          <h1 className="studio-page-title">Function run</h1>
          <p className="studio-page-meta">
            Runs on the selected workspace, and again on each change while watching
          </p>
        </div>
        <span className="studio-spacer" />
        <Button type="button" variant="outline" disabled={!watching} onClick={stop}>
          Stop
        </Button>
        <Button type="submit" disabled={watching || !loaded}>
          Run and watch
        </Button>
      </header>
      <div className="fr-body">
        {saveError === undefined ? null : (
          <div className="fr-invalid fr-save-error" role="alert">
            Not saved: {saveError}. It is tried again on the next edit and when you press Run.
          </div>
        )}
        <div className="fr-main">
          <div className="fr-pane" ref={leftPane}>
            <div className="fr-label">
              <PathWithCopy
                title="Function"
                shown={paths.file}
                copied={paths.absolute?.file ?? paths.file}
                label="function"
              />
            </div>
            <div className="fr-editor">
              <Editor value={code} onChange={setCode} dark={dark} label="Function" typescript />
            </div>
            <Splitter height={argHeight} onChange={setArgHeight} pane={leftPane} />
            <div className="fr-label" id="argument-label">
              <PathWithCopy
                title="Argument (JSON5)"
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
            {argValid ? null : (
              <div className="fr-invalid" role="alert">
                Not valid JSON5. The last valid argument stays in use.
              </div>
            )}
          </div>
          <div className="fr-pane">
            <div className="fr-label">
              <PathWithCopy
                title="Output"
                shown={paths.resultFile ?? ""}
                copied={paths.absolute?.resultFile ?? paths.resultFile ?? ""}
                label="result file"
              />
              {running ? (
                <span className="fr-running" role="status">
                  <span className="fr-spinner" aria-hidden="true" />
                  Running…
                </span>
              ) : null}
            </div>
            <div className="fr-output" aria-busy={running}>
              {entries.length === 0 ? (
                <div className="fr-empty">Run the function to see its output here.</div>
              ) : null}
              {entries.map((entry) =>
                entry.type === "run" ? (
                  <RunCard key={entry.id} record={entry.record} />
                ) : (
                  <div
                    key={entry.id}
                    role={entry.type === "failure" ? "alert" : "status"}
                    className={`studio-notice studio-notice--${entry.type === "failure" ? "error" : "info"} fr-notice`}
                  >
                    {entry.text}
                  </div>
                ),
              )}
            </div>
          </div>
        </div>
      </div>
      <footer className="studio-bottom-bar">
        <span className="fr-state" data-state={running ? "running" : status}>
          <span className="fr-state-dot" aria-hidden="true" />
          {running ? "Running" : watching ? "Watching" : status === "stopped" ? "Stopped" : "Idle"}
        </span>
      </footer>
    </form>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
