const lightTokens = `
  color-scheme: light;
  --background: #ffffff;
  --foreground: #16171d;
  --card: #ffffff;
  --card-foreground: #16171d;
  --popover: #ffffff;
  --popover-foreground: #16171d;
  --muted: #f7f7f9;
  --muted-foreground: #6b6d7c;
  --border: #e6e6ec;
  --input: #e6e6ec;
  --primary: #535ae8;
  --primary-foreground: #ffffff;
  --accent: #eef0fb;
  --accent-foreground: #16171d;
  --studio-canvas: #f5f5f8;
  --studio-sunk: #f7f7f9;
  --studio-ok: #16794a;
  --studio-warn: #b45309;
  --studio-error: #c4302b;
  --studio-edge: #858797;
  --studio-shadow: none;
  --studio-write: #b8400f;
  --studio-write-soft: #fbe6dc;
  --studio-read: #1f5fa8;
  --studio-read-soft: #e1ecf8;
  --studio-shadow-raised: 0 8px 24px rgb(0 0 0 / 0.16);
  --studio-shadow-dialog: 0 16px 48px rgb(0 0 0 / 0.28);
  --studio-backdrop: rgb(0 0 0 / 0.4);
  --studio-logo-1: #9891ff;
  --studio-logo-2: #7775ff;
  --studio-logo-3: #535ae8;
  --kind-static-website: #b4610f;
  --kind-application: #2f6fdb;
  --kind-ai-gateway: #0a7f99;
  --kind-auth: #6e48d8;
  --kind-idp: #b23a9a;
  --kind-resolver: #0b7468;
  --kind-executor: #4d7c0f;
  --kind-workflow: #8a6240;
  --kind-tailordb: #b4195f;
  --kind-secret-vault: #6b6d7c;
`;

const darkTokens = `
  color-scheme: dark;
  --background: #0f1014;
  --foreground: #ececf1;
  --card: #0f1014;
  --card-foreground: #ececf1;
  --popover: #16171c;
  --popover-foreground: #ececf1;
  --muted: #16171c;
  --muted-foreground: #9a9cab;
  --border: #2a2b33;
  --input: #2a2b33;
  --primary: #535ae8;
  --primary-foreground: #ffffff;
  --accent: #22243a;
  --accent-foreground: #ececf1;
  --studio-canvas: #121318;
  --studio-sunk: #16171c;
  --studio-ok: #4ccb86;
  --studio-warn: #f0a04b;
  --studio-error: #f2706b;
  --studio-edge: #626574;
  --studio-shadow: none;
  --studio-write: #f4a57c;
  --studio-write-soft: #4a2716;
  --studio-read: #8ebcf0;
  --studio-read-soft: #1b3350;
  --studio-shadow-raised: 0 8px 24px rgb(0 0 0 / 0.16);
  --studio-shadow-dialog: 0 16px 48px rgb(0 0 0 / 0.28);
  --studio-backdrop: rgb(0 0 0 / 0.4);
  --studio-logo-1: #9891ff;
  --studio-logo-2: #7775ff;
  --studio-logo-3: #dedbff;
  --kind-static-website: #e39a4f;
  --kind-application: #6d9cf0;
  --kind-ai-gateway: #5fd3ec;
  --kind-auth: #a48af0;
  --kind-idp: #e07cc9;
  --kind-resolver: #36b3a4;
  --kind-executor: #8bc34a;
  --kind-workflow: #c79b74;
  --kind-tailordb: #e0528e;
  --kind-secret-vault: #a3a5b4;
`;

const modeIndependentTokens = `
  --radius: 0.5rem;
  --studio-font-sans: "Inter Variable", Inter, "Noto Sans JP", system-ui, sans-serif;
  --studio-font-mono: "JetBrains Mono", ui-monospace, "SF Mono", Menlo, Consolas, monospace;
`;

/** Studio color tokens (AppShell variable names plus Studio extras) and page skeleton classes, as CSS text. */
export const studioThemeCss = `
:root {${lightTokens}${modeIndependentTokens}}
:root.dark {${darkTokens}${modeIndependentTokens}}
@media (prefers-color-scheme: dark) {
  :root:not(.light) {${darkTokens}${modeIndependentTokens}  }
}
body {
  margin: 0;
  background: var(--background);
  color: var(--foreground);
  font-family: var(--studio-font-sans);
  font-size: 14px;
  line-height: 1.5;
}
.studio-page {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: auto minmax(0, 1fr) auto;
  height: 100vh;
  min-height: 0;
  background: var(--background);
  color: var(--foreground);
  font-family: var(--studio-font-sans);
  font-size: 14px;
}
.studio-page-header {
  display: flex;
  align-items: center;
  gap: 10px;
  height: 56px;
  padding: 0 16px 0 20px;
  box-sizing: border-box;
  background: var(--card);
  border-bottom: 1px solid var(--border);
}
.studio-page-heading {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}
.studio-page-title-row {
  display: flex;
  align-items: center;
  gap: 10px;
}
.studio-page-title {
  margin: 0;
  line-height: 1.25;
  font-size: 14px;
  font-weight: 600;
  letter-spacing: -0.01em;
  white-space: nowrap;
}
.studio-page-meta {
  margin: 0;
  padding: 2px 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  color: var(--muted-foreground);
  font-size: 12px;
  line-height: 1.5;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.studio-spacer {
  flex: 1;
}
@media (max-width: 640px) {
  .studio-page-header {
    height: auto;
    min-height: 56px;
    flex-wrap: wrap;
    row-gap: 10px;
    padding-block: 10px;
  }
  .studio-page-heading {
    flex-basis: 100%;
  }
  .studio-page-header .studio-spacer {
    display: none;
  }
}
.studio-columns {
  display: grid;
  min-height: 0;
}
.studio-list,
.studio-inspector {
  min-height: 0;
  overflow: auto;
  background: var(--card);
  box-sizing: border-box;
}
.studio-list {
  padding: 8px;
  border-right: 1px solid var(--border);
}
.studio-inspector {
  border-left: 1px solid var(--border);
}
.studio-bottom-bar {
  display: flex;
  align-items: center;
  gap: 14px;
  min-height: 34px;
  padding: 4px 16px;
  box-sizing: border-box;
  background: var(--card);
  border-top: 1px solid var(--border);
  color: var(--muted-foreground);
  font-size: 14px;
}
.studio-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 12px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--card);
  color: var(--foreground);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
}
.studio-button[hidden] {
  display: none;
}
.studio-button:hover {
  background: var(--studio-sunk);
}
.studio-button:disabled {
  opacity: 0.5;
  cursor: default;
}
.studio-button--primary {
  border-color: var(--primary);
  background: var(--primary);
  color: var(--primary-foreground);
}
.studio-button--primary:hover {
  background: var(--primary);
  filter: brightness(1.08);
}
.studio-input {
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 7px;
  background: var(--background);
  color: var(--foreground);
  font: inherit;
  box-sizing: border-box;
}
.studio-input::placeholder {
  color: var(--muted-foreground);
}
.studio-input:focus,
.studio-button:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: 1px;
}
.studio-segmented {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
}
.studio-segmented > button {
  height: 30px;
  padding: 0 12px;
  border: 0;
  border-right: 1px solid var(--border);
  background: transparent;
  color: var(--muted-foreground);
  font: inherit;
  cursor: pointer;
  white-space: nowrap;
}
.studio-segmented > button:focus-visible {
  outline: 2px solid var(--primary);
  outline-offset: -2px;
}
.studio-segmented > button:last-child {
  border-right: 0;
}
.studio-segmented > button[aria-pressed="true"] {
  background: var(--accent);
  color: var(--foreground);
  font-weight: 500;
}
.studio-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  color: var(--muted-foreground);
  font-size: 12px;
  white-space: nowrap;
}
.studio-mono {
  font-family: var(--studio-font-mono);
}
.studio-label {
  margin: 0;
  color: var(--muted-foreground);
  font-size: 12px;
  font-weight: 600;
  letter-spacing: 0.05em;
  text-transform: uppercase;
}
.studio-table {
  margin: 0;
  padding: 0;
  list-style: none;
  border: 1px solid var(--border);
  border-radius: 8px;
  overflow: hidden;
}
.studio-table > li + li {
  border-top: 1px solid var(--border);
}
.studio-path {
  color: var(--muted-foreground);
  font-family: var(--studio-font-mono);
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.studio-ident {
  padding: 16px 16px 14px;
  border-bottom: 1px solid var(--border);
}
.studio-kind {
  --tc: var(--muted-foreground);
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: 6px;
  color: color-mix(in srgb, var(--tc) 80%, var(--foreground));
  background: color-mix(in srgb, var(--tc) 12%, transparent);
  font-size: 12px;
  font-weight: 600;
}
.studio-kind svg {
  width: 13px;
  height: 13px;
  flex: none;
  color: var(--tc);
}
.studio-name {
  margin: 6px 0 2px;
  font-size: 16px;
  font-weight: 600;
  letter-spacing: -0.01em;
  line-height: 1.3;
  overflow-wrap: anywhere;
}
.studio-name:focus {
  outline: none;
}
.studio-desc {
  margin: 0;
  line-height: 1.45;
  color: var(--muted-foreground);
  overflow-wrap: anywhere;
}
.studio-section {
  padding: 14px 16px 6px;
  border-bottom: 1px solid var(--border);
}
.studio-section:last-child {
  border-bottom: 0;
}
.studio-section > h3 {
  display: flex;
  align-items: baseline;
  gap: 8px;
  margin: 0 0 6px;
  font-size: 14px;
  font-weight: 600;
}
.studio-count {
  color: var(--muted-foreground);
  font-weight: 400;
  font-variant-numeric: tabular-nums;
}
.studio-rows {
  margin: 0;
  padding: 0;
  list-style: none;
}
.studio-rows > li {
  border-top: 1px solid var(--border);
}
.studio-rows > li:first-child {
  border-top: 0;
}
.studio-row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  column-gap: 12px;
  width: 100%;
  height: auto;
  padding: 8px 0;
  border: 0;
  border-radius: 0;
  background: transparent;
  color: var(--foreground);
  font: inherit;
  text-align: left;
}
button.studio-row {
  cursor: pointer;
}
button.studio-row:hover {
  background: transparent;
}
button.studio-row:hover .studio-row-name {
  text-decoration: underline;
}
.studio-row-name {
  min-width: 0;
  font-family: var(--studio-font-mono);
  overflow-wrap: anywhere;
}
.studio-row-value {
  color: var(--muted-foreground);
  text-align: right;
}
.studio-row-sub {
  grid-column: 1 / -1;
  color: var(--muted-foreground);
}
.studio-facts {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 6px 16px;
  margin: 0 0 8px;
}
.studio-facts dt {
  color: var(--muted-foreground);
}
.studio-facts dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.studio-notice {
  --tone: var(--muted-foreground);
  margin: 12px 16px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--tone) 40%, var(--border));
  border-radius: 6px;
  background: color-mix(in srgb, var(--tone) 8%, var(--card));
}
.studio-notice > b {
  display: block;
  color: var(--tone);
  font-weight: 600;
}
.studio-notice--ok {
  --tone: var(--studio-ok);
}
.studio-notice--warn {
  --tone: var(--studio-warn);
}
.studio-notice--error {
  --tone: var(--studio-error);
}
.studio-notice--info {
  background: transparent;
}
.studio-notice--info > b {
  color: var(--foreground);
}
.studio-empty {
  margin: 0 0 8px;
  color: var(--muted-foreground);
}
.studio-state {
  --tone: var(--muted-foreground);
  display: inline-flex;
  align-items: center;
  gap: 6px;
  color: var(--tone);
  font-weight: 600;
}
.studio-state::before {
  content: "";
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--tone);
}
.studio-state--ok {
  --tone: var(--studio-ok);
}
.studio-state--warn {
  --tone: var(--studio-warn);
}
.studio-state--error {
  --tone: var(--studio-error);
}
.studio-code {
  margin: 0 0 10px;
  padding: 10px 12px;
  border-radius: 8px;
  background: var(--studio-sunk);
  font-family: var(--studio-font-mono);
  font-size: 12px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
`;

/** What {@link followHostTheme} reads and writes; {@link browserThemeHost} provides the real one. */
export interface ThemeHost {
  root: { className: string };
  readParentClass: () => string | undefined;
  observeParent: (onChange: () => void) => () => void;
  prefersDark: () => boolean;
  observeScheme: (onChange: () => void) => () => void;
}

/**
 * Keep the page's `dark` / `light` class in step with the parent page's, or with the OS when there is no readable parent.
 * @param host - Where to read the theme from and write it to
 * @returns A function that stops following
 */
export function followHostTheme(host: ThemeHost): () => void {
  const apply = () => {
    const parent = host.readParentClass()?.split(/\s+/) ?? [];
    const dark = parent.includes("dark")
      ? true
      : parent.includes("light")
        ? false
        : host.prefersDark();
    const kept = host.root.className
      .split(/\s+/)
      .filter((name) => name && name !== "dark" && name !== "light");
    host.root.className = [...kept, dark ? "dark" : "light"].join(" ");
  };
  apply();
  const stopParent = host.observeParent(apply);
  const stopScheme = host.observeScheme(apply);
  return () => {
    stopParent();
    stopScheme();
  };
}

/**
 * The {@link ThemeHost} of a browser window; the parent is read only when it is another, same-origin window.
 * @param win - The page's window
 * @returns The host
 */
export function browserThemeHost(win: Window): ThemeHost {
  const parentRoot = () => {
    try {
      return win.parent === win ? undefined : win.parent.document.documentElement;
    } catch {
      return undefined;
    }
  };
  const scheme = win.matchMedia("(prefers-color-scheme: dark)");
  return {
    root: win.document.documentElement,
    readParentClass: () => parentRoot()?.className,
    observeParent: (onChange) => {
      const root = parentRoot();
      if (!root) return () => {};
      const observer = new MutationObserver(onChange);
      observer.observe(root, { attributes: true, attributeFilter: ["class"] });
      return () => observer.disconnect();
    },
    prefersDark: () => scheme.matches,
    observeScheme: (onChange) => {
      scheme.addEventListener("change", onChange);
      return () => scheme.removeEventListener("change", onChange);
    },
  };
}

/** Script body that runs {@link followHostTheme} on a page that cannot import modules. */
export const followHostThemeScript = `(${followHostTheme.toString()})((${browserThemeHost.toString()})(window));`;
