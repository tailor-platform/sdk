import { createStudioClient } from "@lines-db/studio/client";
import { Studio } from "@lines-db/studio/ui";
import "@lines-db/studio/ui/style.css";
import {
  browserThemeHost,
  followHostTheme,
  studioThemeCss,
} from "@tailor-platform/shared/studio-theme";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "./style.css";

interface Session {
  token: string;
  baseUrl: string;
  selected: string;
  datasets: string[];
}

function SeedTab() {
  const [session, setSession] = useState<Session>();
  const [client, setClient] = useState<ReturnType<typeof createStudioClient>>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const dataset = new URLSearchParams(location.search).get("dataset") ?? "";
    void (async () => {
      try {
        const response = await fetch(`session?${new URLSearchParams({ dataset })}`, {
          signal: controller.signal,
        });
        const body = (await response.json()) as Session & { error?: string };
        if (!response.ok) throw new Error(body.error ?? "Could not open seed data.");
        if (controller.signal.aborted) return;
        setSession(body);
        setClient(
          createStudioClient({
            token: body.token,
            baseUrl: new URL(body.baseUrl, location.href).href,
          }),
        );
        setError("");
      } catch (error) {
        if (!controller.signal.aborted)
          setError(error instanceof Error ? error.message : String(error));
      }
    })();
    return () => controller.abort();
  }, [attempt]);

  if (error)
    return (
      <div className="studio-notice studio-notice--error" role="alert">
        <b>Could not open seed data</b>
        <p>{error}</p>
        <button
          className="studio-button"
          onClick={() => {
            setError("");
            setAttempt(attempt + 1);
          }}
        >
          Retry
        </button>
      </div>
    );
  if (!session || !client)
    return (
      <p className="seed-loading" role="status">
        Loading seed data…
      </p>
    );
  return (
    <Studio
      client={client}
      hide={{ themeToggle: true }}
      renderTitle={(table) => (
        <div className="studio-page-heading">
          <h1 className="studio-page-title">Seed</h1>
          <p className="studio-page-meta">
            {table ? `${table.name} · ${table.shown} rows` : "Browse and edit local seed data"}
          </p>
        </div>
      )}
      headerEnd={
        <label className="seed-dataset">
          Dataset
          <select
            className="studio-input"
            value={session.selected}
            onChange={(event) => {
              if (!window.confirm("Switch datasets? Unsaved changes will be discarded.")) return;
              const url = new URL(location.href);
              if (event.target.value) url.searchParams.set("dataset", event.target.value);
              else url.searchParams.delete("dataset");
              location.assign(url);
            }}
          >
            <option value="">Base</option>
            {session.datasets.map((name) => (
              <option key={name} value={name}>
                Base + {name}
              </option>
            ))}
          </select>
        </label>
      }
    />
  );
}

followHostTheme(browserThemeHost(window));
const style = document.createElement("style");
style.textContent = studioThemeCss;
document.head.append(style);
createRoot(document.getElementById("root")!).render(<SeedTab />);
