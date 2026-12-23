import { RotateCw } from "lucide-static";
import { h, onClick } from "./dom";

export interface Handlers {
  /** Re-analyze the project. Omitted when the graph is embedded in the page, which hides the button. */
  refresh?(): void;
}

export type Status =
  | { kind: "loading" }
  | {
      kind: "error";
      message: string;
      /** Load the graph again. Omitted when there is nothing to fetch, which hides `Retry`. */
      retry?: () => void;
    };

/** The page around a screen: a header with the title, its tools and re-analyze, a band and a body. */
export interface Page {
  shell: HTMLElement;
  tools: HTMLElement;
  refresh: HTMLButtonElement;
  band: HTMLElement;
  body: HTMLElement;
  handlers?: Handlers;
  observer?: ResizeObserver;
}

export interface PageSpec {
  title: string;
  /** Label of the band under the header, such as a legend. */
  band: string;
  /** Link to the other screen of a page that shows more than one. */
  switchTo?: { label: string; href: string };
}

const REFRESH_LABEL = "Analyze again";

const pages = new WeakMap<HTMLElement, Page>();

function refreshButton(page: () => Page): HTMLButtonElement {
  const button = h("button", {
    class: "studio-button icon-button refresh",
    type: "button",
    "aria-label": REFRESH_LABEL,
    title: REFRESH_LABEL,
    hidden: "",
  });
  button.innerHTML = RotateCw.trim();
  button.querySelector("svg")?.setAttribute("aria-hidden", "true");
  return onClick(button, () => {
    button.disabled = true;
    button.setAttribute("aria-busy", "true");
    page().handlers?.refresh?.();
  });
}

/**
 * The page rendered into `root`, built on first use and kept so focus survives updates.
 * @param root - Element the screen is rendered into
 * @param spec - Title, band label, and link to the other screen
 * @returns The page
 */
export function pageOf(root: HTMLElement, spec: PageSpec): Page {
  const existing = pages.get(root);
  if (existing) return existing;
  const page: Page = {
    shell: h("div", { class: "shell" }),
    tools: h("div", { class: "tools" }),
    refresh: refreshButton(() => page),
    band: h("div", { class: "band", role: "group", "aria-label": spec.band }),
    body: h("div", { class: "view", "data-scroll": "view" }),
  };
  page.shell.append(
    h(
      "header",
      { class: "ctx studio-page-header" },
      h(
        "div",
        { class: "studio-page-heading" },
        h("h1", { class: "studio-page-title" }, spec.title),
        h(
          "span",
          {
            class: "studio-page-meta",
            title: "Read from tailor.config.ts and your code, not from a deployed workspace",
          },
          "Local definition",
        ),
      ),
      h("span", { class: "studio-spacer" }),
      page.tools,
      spec.switchTo &&
        h("a", { class: "studio-button", href: spec.switchTo.href }, spec.switchTo.label),
      page.refresh,
    ),
    page.band,
    page.body,
  );
  root.replaceChildren(page.shell);
  pages.set(root, page);
  return page;
}

/**
 * Show the page ready for a new graph: re-analyze enabled when the host can re-analyze.
 * @param page - Page from {@link pageOf}
 * @param handlers - Callbacks for user interaction
 */
export function resetPage(page: Page, handlers: Handlers | undefined): void {
  page.handlers = handlers;
  page.refresh.hidden = handlers?.refresh === undefined;
  page.refresh.disabled = false;
  page.refresh.removeAttribute("aria-busy");
}

function retryButton(retry: () => void): HTMLButtonElement {
  const button = h("button", { class: "studio-button", type: "button" }, "Retry");
  return onClick(button, () => {
    button.disabled = true;
    button.textContent = "Retrying…";
    retry();
  });
}

/**
 * Render the loading or error state: the header, with a message in place of the screen.
 * @param root - Element the screen is rendered into
 * @param spec - Title and band label of the screen
 * @param status - Loading, or an error with its (possibly multi-line) message and a way to retry
 */
export function renderStatus(root: HTMLElement, spec: PageSpec, status: Status): void {
  const page = pageOf(root, spec);
  resetPage(page, undefined);
  page.observer?.disconnect();
  page.shell.classList.remove("flow-shell");
  page.shell.style.removeProperty("--list-width");
  page.tools.replaceChildren();
  page.band.replaceChildren();
  page.body.className = "view";
  page.body.replaceChildren(
    status.kind === "loading"
      ? h("div", { class: "status", role: "status" }, h("p", {}, "Analyzing the project…"))
      : h(
          "div",
          { class: "status", role: "alert" },
          h("h2", {}, "Could not analyze the project"),
          h("pre", {}, status.message),
          status.retry && retryButton(status.retry),
        ),
  );
}

/**
 * Run `update`, then scroll each area marked `data-scroll` back to where it was, so choosing
 * something does not move what the reader was looking at.
 * @param root - Element the screen is rendered into
 * @param update - Re-renders the screen
 */
export function keepScroll(root: HTMLElement, update: () => void): void {
  const known = scrolled.get(root) ?? new Map<string, readonly [number, number]>();
  scrolled.set(root, known);
  for (const el of root.querySelectorAll<HTMLElement>("[data-scroll]")) {
    if (el.dataset.scroll !== undefined)
      known.set(el.dataset.scroll, [el.scrollTop, el.scrollLeft]);
  }
  update();
  for (const el of root.querySelectorAll<HTMLElement>("[data-scroll]")) {
    const at = el.dataset.scroll === undefined ? undefined : known.get(el.dataset.scroll);
    if (at) [el.scrollTop, el.scrollLeft] = at;
  }
}

/** Scroll positions by `data-scroll` key, kept while an area is off screen so it comes back. */
const scrolled = new WeakMap<HTMLElement, Map<string, readonly [number, number]>>();
