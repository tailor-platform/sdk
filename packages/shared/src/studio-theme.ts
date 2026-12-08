const lightTokens = `
  color-scheme: light;
  --background: #f9f9fb;
  --foreground: #101010;
  --card: #ffffff;
  --card-foreground: #101010;
  --popover: #ffffff;
  --popover-foreground: #101010;
  --muted: #f3f3f8;
  --muted-foreground: #63637a;
  --border: #e5e7eb;
  --input: #e5e7eb;
  --primary: #535ae8;
  --primary-foreground: #ffffff;
  --accent: #eceefe;
  --accent-foreground: #101010;
  --studio-sunk: #f3f3f8;
  --studio-ok: #15803d;
  --studio-warn: #b45309;
  --studio-error: #b91c1c;
  --studio-edge: #a3a6b8;
  --studio-shadow: 0 1px 2px rgb(0 0 0 / 0.08), 0 4px 12px rgb(0 0 0 / 0.07);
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
  --kind-static-website: #a85a06;
  --kind-application: #2456d6;
  --kind-ai-gateway: #0a7f99;
  --kind-auth: #7137d8;
  --kind-idp: #a3238f;
  --kind-resolver: #0b7468;
  --kind-executor: #4d7c0f;
  --kind-workflow: #7a5230;
  --kind-tailordb: #b4195f;
  --kind-secret-vault: #475569;
`;

const darkTokens = `
  color-scheme: dark;
  --background: #1c1917;
  --foreground: #f5f5f4;
  --card: #231f1d;
  --card-foreground: #f5f5f4;
  --popover: #231f1d;
  --popover-foreground: #f5f5f4;
  --muted: #171412;
  --muted-foreground: #a8a29e;
  --border: #35302d;
  --input: #35302d;
  --primary: #8b90f7;
  --primary-foreground: #111111;
  --accent: #2a2a4a;
  --accent-foreground: #f5f5f4;
  --studio-sunk: #171412;
  --studio-ok: #4ade80;
  --studio-warn: #fbbf24;
  --studio-error: #f87171;
  --studio-edge: #6b625c;
  --studio-shadow: 0 1px 2px rgb(0 0 0 / 0.4), 0 4px 12px rgb(0 0 0 / 0.3);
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
  --kind-static-website: #f0aa58;
  --kind-application: #7fa5ff;
  --kind-ai-gateway: #5fd3ec;
  --kind-auth: #b9a0ff;
  --kind-idp: #ee8fdc;
  --kind-resolver: #52c9ba;
  --kind-executor: #a3d65c;
  --kind-workflow: #d2a679;
  --kind-tailordb: #f490ba;
  --kind-secret-vault: #a9b6c8;
`;

const modeIndependentTokens = `
  --radius: 0.5rem;
  --studio-font-sans: "Inter Variable", Inter, "Noto Sans JP", system-ui, sans-serif;
  --studio-font-mono: ui-monospace, "SF Mono", Menlo, Consolas, monospace;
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
  gap: 12px;
  height: 64px;
  padding: 0 16px;
  box-sizing: border-box;
  background: var(--card);
  border-bottom: 1px solid var(--border);
}
.studio-page-heading {
  display: flex;
  flex-direction: column;
  gap: 2px;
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
  font-size: 18px;
  font-weight: 600;
  white-space: nowrap;
}
.studio-page-meta {
  margin: 0;
  color: var(--muted-foreground);
  font-size: 14px;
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
    min-height: 64px;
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
  border-radius: 6px;
  background: var(--card);
  color: var(--foreground);
  font: inherit;
  font-weight: 500;
  cursor: pointer;
  white-space: nowrap;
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
  font-weight: 600;
}
.studio-button--primary:hover {
  background: var(--primary);
  filter: brightness(1.08);
}
.studio-input {
  height: 32px;
  padding: 0 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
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
  border-radius: 6px;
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
.studio-segmented > button:last-child {
  border-right: 0;
}
.studio-segmented > button[aria-pressed="true"] {
  background: var(--accent);
  color: var(--foreground);
}
.studio-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 10px;
  border: 1px solid var(--border);
  border-radius: 999px;
  color: var(--muted-foreground);
  font-size: 14px;
  white-space: nowrap;
}
.studio-mono {
  font-family: var(--studio-font-mono);
}
.studio-ident {
  padding: 16px 16px 14px;
  border-bottom: 1px solid var(--border);
}
.studio-kind {
  --tc: var(--muted-foreground);
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 2px 10px 2px 8px;
  border-radius: 999px;
  color: color-mix(in srgb, var(--tc) 82%, var(--foreground));
  background: color-mix(in srgb, var(--tc) 12%, var(--card));
  font-weight: 600;
}
.studio-kind svg {
  width: 16px;
  height: 16px;
  flex: none;
}
.studio-name {
  margin: 4px 0 2px;
  font-family: var(--studio-font-mono);
  font-size: 18px;
  font-weight: 600;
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
  border-radius: 6px;
  background: var(--studio-sunk);
  font-family: var(--studio-font-mono);
  font-size: 14px;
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
