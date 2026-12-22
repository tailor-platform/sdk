import { runInNewContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";
import {
  followHostTheme,
  followHostThemeScript,
  studioThemeCss,
  type ThemeHost,
} from "./studio-theme";

const tokens = (block: string) =>
  new Set([...block.matchAll(/(--[a-z0-9-]+):/g)].map((match) => match[1]));
const block = (selector: string) => studioThemeCss.split(`${selector} {`)[1]!.split("}")[0]!;

describe("studioThemeCss", () => {
  test("light and dark define the same tokens", () => {
    expect(tokens(block(":root.dark"))).toEqual(tokens(block(":root")));
  });

  test("the OS dark fallback defines the same tokens as light", () => {
    expect(tokens(block(":root:not(.light)"))).toEqual(tokens(block(":root")));
  });

  test("hover states stay neutral", () => {
    const hovers = [...studioThemeCss.matchAll(/:hover \{([^}]*)\}/g)].map((match) => match[1]);
    for (const body of hovers) expect(body).not.toContain("var(--accent)");
  });

  test("text uses only the 12, 14 and 16px steps", () => {
    const sizes = new Set(
      [...studioThemeCss.matchAll(/font-size: (\d+)px/g)].map((match) => Number(match[1])),
    );
    expect([...sizes].filter((size) => ![12, 14, 16].includes(size))).toEqual([]);
  });

  test("titles stay at body size and sit beside their meta", () => {
    expect(block(".studio-page-title")).toContain("font-size: 14px");
    expect(block(".studio-page-header")).toContain("height: 56px");
    expect(block(".studio-page-heading")).not.toContain("flex-direction: column");
  });

  test("a hidden button stays hidden", () => {
    expect(block(".studio-button[hidden]")).toContain("display: none");
  });

  test("defines the inspector parts every tab shares", () => {
    for (const selector of [
      ".studio-ident",
      ".studio-kind",
      ".studio-name",
      ".studio-desc",
      ".studio-section",
      ".studio-count",
      ".studio-rows",
      ".studio-facts",
      ".studio-notice",
      ".studio-empty",
      ".studio-state",
      ".studio-code",
    ]) {
      expect(studioThemeCss).toContain(`${selector} {`);
    }
  });

  test("states are words, not filled badges", () => {
    expect(block(".studio-state")).not.toContain("background");
  });

  test("pins the accent and surfaces", () => {
    expect(block(":root")).toContain("--primary: #535ae8");
    expect(block(":root.dark")).toContain("--background: #0f1014");
    expect(studioThemeCss).not.toMatch(/gradient|--sidebar-/);
  });
});

function fakeHost(initial: { parent?: string; dark?: boolean; className?: string }) {
  const state = { parent: initial.parent, dark: initial.dark ?? false };
  const listeners = { parent: () => {}, scheme: () => {} };
  const stops = { parent: vi.fn(), scheme: vi.fn() };
  const host: ThemeHost = {
    root: { className: initial.className ?? "x" },
    readParentClass: () => state.parent,
    observeParent: (onChange) => {
      listeners.parent = onChange;
      return stops.parent;
    },
    prefersDark: () => state.dark,
    observeScheme: (onChange) => {
      listeners.scheme = onChange;
      return stops.scheme;
    },
  };
  return { host, state, listeners, stops };
}

describe("followHostTheme", () => {
  test("applies the parent class", () => {
    const { host } = fakeHost({ parent: "dark" });
    followHostTheme(host);
    expect(host.root.className).toBe("x dark");
  });

  test("follows parent class changes", () => {
    const { host, state, listeners } = fakeHost({ parent: "dark" });
    followHostTheme(host);
    state.parent = "light";
    listeners.parent();
    expect(host.root.className).toBe("x light");
  });

  test("falls back when parent is unreadable", () => {
    const { host } = fakeHost({ dark: true });
    followHostTheme(host);
    expect(host.root.className).toBe("x dark");
  });

  test("falls back to the OS when the parent has no theme class", () => {
    const { host, state, listeners } = fakeHost({ parent: "js", dark: true });
    followHostTheme(host);
    expect(host.root.className).toBe("x dark");
    state.dark = false;
    listeners.scheme();
    expect(host.root.className).toBe("x light");
  });

  test("follows OS changes in fallback", () => {
    const { host, state, listeners } = fakeHost({ dark: true });
    followHostTheme(host);
    state.dark = false;
    listeners.scheme();
    expect(host.root.className).toBe("x light");
  });

  test("stop disconnects observers", () => {
    const { host, stops } = fakeHost({ parent: "light" });
    followHostTheme(host)();
    expect(stops.parent).toHaveBeenCalledWith();
    expect(stops.scheme).toHaveBeenCalledWith();
  });
});

test("script runs on its own against a window without a parent", () => {
  const root = { className: "" };
  const fakeWindow = {
    document: { documentElement: root },
    matchMedia: () => ({
      matches: true,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  } as unknown as Record<string, unknown>;
  fakeWindow.parent = fakeWindow;
  runInNewContext(followHostThemeScript, { window: fakeWindow });
  expect(root.className).toBe("dark");
});
