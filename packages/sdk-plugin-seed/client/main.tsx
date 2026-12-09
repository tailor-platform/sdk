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
import type { SeedSession } from "../src/ui";
import "./style.css";

followHostTheme(browserThemeHost(window));
const scopedTokens = studioThemeCss
  .split("body {")[0]!
  .replace(/:root(?:\.dark|:not\(\.light\))?/g, "$& .lines-db-studio");

function SeedFrame() {
  const [selection, setSelection] = useState({ dataset: "base" });
  const [session, setSession] = useState<
    SeedSession & { dataset: string; client: ReturnType<typeof createStudioClient> }
  >();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(true);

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
    <>
      <style>{studioThemeCss + scopedTokens}</style>
      {error && (
        <div role="alert" className="seed-notice">
          {error}
        </div>
      )}
      {loading && (
        <div role="status" className="seed-notice">
          Loading seed data…
        </div>
      )}
      {session && !loading && (
        <Studio
          client={session.client}
          hide={{ themeToggle: true }}
          renderTitle={(table) => (
            <div className="seed-title">
              <strong>{table?.name ?? "Seed"}</strong>
              {table && (
                <span>
                  {table.shown} of {table.rowCount} rows
                </span>
              )}
            </div>
          )}
          headerEnd={
            <label className="seed-dataset">
              Dataset
              <select
                aria-label="Dataset"
                value={session.dataset}
                onChange={(event) => {
                  const next = event.target.value;
                  if (window.confirm("Switch datasets? Any unsaved changes will be discarded."))
                    setSelection({ dataset: next });
                }}
              >
                {session.choices.map((choice) => (
                  <option key={choice.id} value={choice.id}>
                    {choice.title}
                  </option>
                ))}
              </select>
            </label>
          }
        />
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(<SeedFrame />);
