import { FLAG_ICON, styleOf } from "./icons";
import type { NodeKind } from "@tailor-platform/sdk/cli";

export type Child = Node | string | false | undefined;

export const SVG_NS = "http://www.w3.org/2000/svg";

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | undefined> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attrs)) {
    if (value !== undefined) el.setAttribute(name, value);
  }
  for (const child of children) {
    if (child !== false && child !== undefined) el.append(child);
  }
  return el;
}

/** Documents that already close a popover on a click outside or Esc. */
const closesPopover = new WeakSet<Document>();

/**
 * Close open `details.popover-details`: all a click is outside of, or the one in use on Esc. Listen once per document,
 * and find the popovers when an event comes, so a re-render that replaces it leaves no listener
 * behind on the old one.
 * @param doc - Document the popovers are in
 */
export function closeOnOutside(doc: Document): void {
  if (closesPopover.has(doc)) return;
  closesPopover.add(doc);
  const open = () => [...doc.querySelectorAll<HTMLDetailsElement>("details.popover-details[open]")];
  doc.addEventListener("pointerdown", (event) => {
    for (const el of open()) {
      if (event.target instanceof Node && !el.contains(event.target)) el.open = false;
    }
  });
  doc.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    const panels = open();
    // The one in use, or else the last, which is the one opened over the others.
    const el = panels.find((panel) => panel.contains(doc.activeElement)) ?? panels.at(-1);
    if (!el) return;
    el.open = false;
    el.querySelector("summary")?.focus();
  });
}

/** The words of a name, which may go on to the next line between them. */
export function breakable(words: string[]): Child[] {
  return words.flatMap((word, i) => (i === 0 ? [word] : [h("wbr"), word]));
}

export function onClick<T extends HTMLElement>(el: T, listener: () => void): T {
  el.addEventListener("click", listener);
  return el;
}

export function icon(kind: NodeKind, small = false): HTMLElement {
  const { icon: svg, colorVar } = styleOf(kind);
  const el = h("span", { class: small ? "ic sm" : "ic", "aria-hidden": "true" });
  el.style.setProperty("--tc", `var(${colorVar})`);
  el.innerHTML = svg;
  return el;
}

export function flag(label: string): HTMLElement {
  const el = h("span", { class: "flag", role: "img", "aria-label": label, title: label });
  el.innerHTML = FLAG_ICON;
  return el;
}

export function lineSample(dashed: boolean): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "ln");
  svg.setAttribute("viewBox", "0 0 44 10");
  svg.setAttribute("aria-hidden", "true");
  const line = document.createElementNS(SVG_NS, "line");
  for (const [name, value] of Object.entries({ x1: "0", y1: "5", x2: "44", y2: "5" })) {
    line.setAttribute(name, value);
  }
  if (dashed) line.setAttribute("stroke-dasharray", "6 5");
  svg.append(line);
  return svg;
}
