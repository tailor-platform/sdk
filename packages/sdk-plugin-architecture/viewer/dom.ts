import { FLAG_ICON, styleOf } from "./icons";
import type { Mark } from "./panel";
import type { NodeKind } from "@tailor-platform/sdk/cli";

export type Child = Node | string | false | undefined;

const FLAG_LABEL = "Has references that could not be resolved";
const SVG_NS = "http://www.w3.org/2000/svg";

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

export function onClick<T extends HTMLElement>(el: T, listener: () => void): T {
  el.addEventListener("click", listener);
  return el;
}

export function classes(...names: (string | false)[]): string {
  return names.filter(Boolean).join(" ");
}

export function icon(kind: NodeKind, small = false): HTMLElement {
  const { icon: svg, colorVar } = styleOf(kind);
  const el = h("span", { class: small ? "ic sm" : "ic", "aria-hidden": "true" });
  el.style.setProperty("--tc", `var(${colorVar})`);
  el.innerHTML = svg;
  return el;
}

export function mark(value: Mark): HTMLElement {
  return h("i", { class: value === "R" ? "m r" : "m w" }, value);
}

export function flag(): HTMLElement {
  const el = h("span", { class: "flag", role: "img", "aria-label": FLAG_LABEL, title: FLAG_LABEL });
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
