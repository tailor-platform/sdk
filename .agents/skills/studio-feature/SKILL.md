---
name: studio-feature
description: >
  Add or change a feature in `tailor studio`: a new tab, a plugin page, or UI in an
  existing view (Architecture, Data flow, ERD, Function run). Use when editing
  `packages/sdk-plugin-studio`, a plugin's `tailorUi` entry, `packages/shared/src/studio-theme.ts`,
  or the viewers under `packages/sdk-plugin-architecture/viewer`, `packages/sdk-plugin-tailordb-erd`,
  `packages/sdk-plugin-function-ui`, or `packages/sdk-plugin-workflow-ui`.
metadata:
  internal: true
---

# Adding a feature to Studio

`tailor studio` is a local shell (`packages/sdk-plugin-studio`) that hosts plugin pages as tabs.
Each tab is a plugin UI served under `/plugins/<id>/`; the shell only owns the frame, the tab bar,
the theme switch, and the selection it shares with the pages.

## Where things live

| What                                                           | Where                                                                               |
| -------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Shell server, default tab list and order                       | `packages/sdk-plugin-studio/src/serve.ts` (`DEFAULT_TABS`)                          |
| Tab icons                                                      | `packages/sdk-plugin-studio/client/tab-icons.tsx` (`ICONS`, falls back to `Puzzle`) |
| Manifest validation, reserved ids (`api`, `plugins`, `assets`) | `packages/sdk-plugin-studio/src/manifest.ts`                                        |
| Plugin UI contract                                             | `packages/sdk-plugin-studio/README.md`, "Mounting a plugin's UI"                    |
| Shared theme (classes and tokens)                              | `packages/shared/src/studio-theme.ts`                                               |
| Color guard                                                    | `packages/shared/src/studio-colors.test.ts`                                         |
| Architecture and Data flow viewers                             | `packages/sdk-plugin-architecture/viewer`                                           |
| ERD                                                            | `packages/sdk-plugin-tailordb-erd/src`                                              |
| Function run                                                   | `packages/sdk-plugin-function-ui` (`client` is React, `src` serves it)              |
| Workflow                                                       | `packages/sdk-plugin-workflow-ui` (`client` is React, `src` serves it)              |

## Adding a tab

1. Declare the page in the plugin's `package.json`:
   `"tailorUi": { "id": "<id>", "title": "<Title>", "kind": "module", "entry": "./dist/ui.js" }`
   When one package serves several tabs, put the others in a `tailorUiTabs` array; keep
   `tailorUi` a single object, since older Studio versions fail on anything else.
2. The entry's default export is a `UiHandler`:
   `(request, { basePath, getSelection, onSelectionChange }) => Response`. Build every URL from
   `basePath`; the page is served under `/plugins/<id>/`, and the hash of `/<id>#...` is passed on
   to the page, so put view state that should survive a reload or a shared link in the hash.
3. To ship it by default, add it to `DEFAULT_TABS` in `serve.ts` at the position it should take,
   and give it an icon in `tab-icons.tsx`.
4. Inline `studioThemeCss` and `followHostThemeScript` from `@tailor-platform/shared/studio-theme`
   in the page's `<head>`, as `sdk-plugin-architecture/src/viewer.ts` does, so the page follows the
   shell's light or dark theme.
5. If the package is new to Studio, add its UI directories to the list in `studio-colors.test.ts`.

## Styling

- Use only theme tokens (`--studio-*`, `--kind-*`, `--primary`, `--accent`, `--popover`, ...) and the
  `studio-*` classes (`studio-page`, `studio-page-header`, `studio-button`, `studio-input`,
  `studio-segmented`, `studio-pill`, `studio-notice`, `studio-rows`, ...). Do not write color
  literals: hex colors and color functions (`rgb()`, `hsl()`, `oklch()`, ...) fail
  `studio-colors.test.ts`. Named colors (`red`, `white`, ...) are not allowed either, but the test
  does not detect them, so look for them yourself. Derive tints with
  `color-mix(in oklab, var(--token) N%, transparent)`.
- Check every change in both light and dark themes.
- Use only three text sizes: 16px for the heading of the selected item, 14px for body text and
  titles, 12px for meta (pills, counts, file paths, uppercase section labels). Do not enlarge a title
  to mark it: make it 600 weight and let its position (header row, top of a pane) say it is a title.
  Put a page's meta in a pill beside its title, not under it.
- Divide panes with 1px borders only; no shadows on cards. Controls are 32px tall. Use the primary
  color only for actions. No gradients, no background grids, no left-only accent borders.
- Extend `studio-theme.ts` when a pattern is needed by more than one page; keep page-only styles in
  the page's own stylesheet.

## Interaction rules

Pages re-render on polling and on every click, so these keep the UI steady:

- **Nothing moves when you click.** A control keeps its position whatever state it is in: reserve
  space for bands, chips and counts (`min-height`), place toggles where a changing label cannot push
  them, and show extra content in a popover instead of expanding it inline above other content.
- **Keep scroll across re-renders.** Mark each scroll container with `data-scroll="<stable key>"`
  and wrap the re-render in `keepScroll(root, update)` (see `viewer/page.ts`). Do not call
  `scrollIntoView` on re-render; only reveal the current row inside its own list when it is out of
  view.
- **Keep focus across re-renders.** Give focusable elements a `data-focus` key and restore it after
  the update.
- **Keep transient UI state in module state**, such as an open `<details>`, a list width or the
  current choice, so a poll does not reset it. Persist user preferences, such as a resized pane, in
  `localStorage` under `tailor-studio:<page>:<name>`, wrapped in `try`/`catch`.
- **Animate disclosures without shifting their summary.** Use `interpolate-size: allow-keywords`
  with a `::details-content` transition, align the row to the top, and honor
  `prefers-reduced-motion`.
- **Focus rings must stay visible.** An `overflow` container clips outlines; either inset the ring
  (`outline-offset: -3px`) or let the outer container overflow and scroll only the inner list.
- **Sticky headers own their padding.** A sticky header inside a padded scroll container needs a
  negative `top` and margin equal to the padding, plus its own background, so rows do not show
  above it.
- **Keyboard:** Esc clears a selection or closes a popover; resizers are `role="separator"` with
  arrow keys, Home/End, and double-click to reset.

## Running it

```bash
pnpm install
pnpm build
cd example && node ../packages/sdk-plugin-studio/bin/cli.mjs --port 7777
```

This is what `tailor studio` runs, using the workspace builds. The plugins import the built
`@tailor-platform/sdk`, so build the whole workspace once on a fresh checkout; after that, rebuild
only the packages you change (`pnpm --filter <package> run build`). `packages/shared` has no build of
its own: its theme is bundled into every Studio package, so after changing it run `pnpm build` again. Open
`<tab-id>` under the URL Studio prints: when 7777 is taken, it warns and listens on the next free port.

Studio imports each plugin's UI handler once at startup, and pages that inline their HTML, CSS or
the theme (`studioThemeCss`) are built into that handler. Restart Studio after rebuilding a
handler, the shell, or `packages/shared`; a reload is enough only for assets a handler reads from
disk on each request. Before calling a UI change done, drive it in a browser: click the controls
you changed, take screenshots in both themes, and measure that elements next to them did not move
(compare `getBoundingClientRect()` before and after the click).

## Checks

Run in each package you changed:

```bash
pnpm -s typecheck && pnpm -s lint && pnpm -s vitest run && pnpm -s knip
```

Then from the repository root, `pnpm -s exec oxfmt --check <changed paths>`, and
`pnpm -s vitest run` in `packages/shared` for the color guard.

- Put view logic in a pure model (`*-model.ts`) and test it there; keep DOM code thin.
- knip fails on unused exports: export only what another module imports.
- Update the package README when the user-visible behavior changes, and add a changeset
  (see [Changeset Conventions](../../../docs/changeset.md)).
- Tests, fixtures and docs use generic names (orders, customers, products), never a real project's.
