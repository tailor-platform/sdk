# @tailor-platform/sdk-plugin-tailordb-erd

Tailor CLI plugin that provides the `tailor tailordb erd` commands: export, diff, serve, and deploy a TailorDB ERD viewer built from your local TailorDB schema.

> [!NOTE]
> This package is primarily a **CLI plugin**: it ships an external `tailor-tailordb-erd` executable that the Tailor CLI dispatches to when you run `tailor tailordb erd`. It also ships a small config plugin, `tailordbErdPlugin`, used only to configure deploy targets via `definePlugins()` in `tailor.config.ts`.

## Installation

Install it next to `@tailor-platform/sdk` in your project:

```bash
npm install -D @tailor-platform/sdk-plugin-tailordb-erd
```

The Tailor CLI discovers the plugin automatically from `node_modules/.bin` (or your `PATH`). Run `tailor plugin list` to confirm it resolves.

## Usage

```bash
# Build the ERD viewer for a namespace into .tailor/erd/<namespace>/dist
tailor tailordb erd export --namespace my-db

# Serve the ERD viewer locally with watch reload
tailor tailordb erd serve --namespace my-db --open

# Show the ERD viewer as a tab of the local web UI (requires @tailor-platform/sdk-plugin-studio)
tailor studio

# Render an HTML diff between two exported ERD viewers
tailor tailordb erd diff --base-html base.html --head-html head.html -o diff.html

# Deploy the ERD viewer to the static website configured in `tailordbErdPlugin({ sites })`
tailor tailordb erd deploy --namespace my-db
```

In `tailor studio`, the selected table has a **Data flow** button that opens the Data flow tab on that table.

In `tailor studio`, the ERD is read when Studio starts, and the ERD tab shows it. Studio does not watch files, so edits appear after `Reload schema` (the button at the top right); reloading the browser shows the ERD read last. When reading fails (for example, a table file has a syntax error) or takes more than a minute, the tab shows why, and opening the tab again or `Reload schema` reads it again.

`serve` rebuilds the ERD when the config or a table file changes. A rebuild that fails or takes more than a minute is reported in the terminal, and `serve` keeps serving the last successful build.

`serve` listens on `127.0.0.1` only, on a free port or the `--port` you give (the next free one when it is taken). It accepts requests only for `127.0.0.1` / `localhost` on that port and rejects requests a browser marks as sent from a page of another site or another `localhost` port, so other web pages in your browser cannot read the ERD. To open it from another machine, forward the same port number (for example `ssh -L 8080:127.0.0.1:8080 <host>` with `--port 8080`) and open the printed URL. If `serve` warns that the port is already in use, forward the port it says it is listening on instead, with the same number on both ends, or free the port and start `serve` again.

`deploy` publishes to the static website configured for each namespace via `tailordbErdPlugin({ sites })` in your `tailor.config.ts`:

```ts
import { definePlugins } from "@tailor-platform/sdk";
import { tailordbErdPlugin } from "@tailor-platform/sdk-plugin-tailordb-erd";

export const plugins = definePlugins(
  // TailorDB namespace name → static website name
  tailordbErdPlugin({ sites: { "my-db": "my-erd-site" } }),
);
```

Each site name must match a static website defined in `staticWebsites` in the same config.

`deploy` takes the workspace's [deploy lock](https://github.com/tailor-platform/sdk/blob/main/packages/sdk/docs/cli/workspace.md#deploy-lock) while it uploads, and stops with `DEPLOY_LOCK_HELD` when another run holds it. Pass `--lock-wait-timeout 5m` to wait for that run instead.

`export`, `serve`, and `deploy` do not support a `tailor.config.ts` defined with `defineWorkspace()` or `defineApp()` (Beta) yet: they stop with `CONFIG_KIND_UNSUPPORTED`, and the ERD tab of `tailor studio` shows that error's message in place of the ERD.

Run `tailor tailordb erd <command> --help` for the full option reference.
