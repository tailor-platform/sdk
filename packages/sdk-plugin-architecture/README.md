# @tailor-platform/sdk-plugin-architecture

Tailor CLI plugin that provides the `tailor architecture` commands: export or serve the architecture of your application, meaning its resources and how they use each other, as JSON or as an HTML viewer. It also adds the Architecture and Data flow tabs to `tailor studio`.

> [!NOTE]
> This package is a **CLI plugin**: it ships an external `tailor-architecture` executable that the Tailor CLI dispatches to when you run `tailor architecture`.

## Installation

Install it next to `@tailor-platform/sdk` in your project:

```bash
npm install -D @tailor-platform/sdk-plugin-architecture
```

The Tailor CLI discovers the plugin automatically from `node_modules/.bin` (or your `PATH`). Run `tailor plugin list` to confirm it resolves.

## Usage

```bash
# Print the architecture graph as JSON
tailor architecture export

# Write the graph to a file
tailor architecture export -o architecture.json

# Write a self-contained HTML viewer that needs no server
tailor architecture export --html -o architecture.html

# Serve the viewer locally; it updates when project files change
tailor architecture serve --open

# Show the viewer as a tab of the local web UI (requires @tailor-platform/sdk-plugin-studio)
tailor studio

# Use a specific config file
tailor architecture export -c path/to/tailor.config.ts
```

The JSON output has a `version`, the `app` it describes, and its `nodes` and `edges`.

The viewer is an overview: one card per service the application deploys (applications, static websites, AI gateways, Auth, IdPs, resolver namespaces, TailorDB services and secret vaults), one card for all executors and one for all workflows, in four columns (Entry & API, Auth, Logic, Data & secrets), with the lines between them. A card with a warning sign uses something the config does not declare, such as a secret read in code but not defined in the config; hover the sign for the names. A card whose functions have lines the analysis could not follow shows "N lines not traced", counting each line once; hover it for the lines and how many functions reach each. Data flow lists the same lines at the top of the page.

Click a card to keep only it and what it connects to; the rest fades, and each of its lines shows how many relations it stands for. Click a line, or the number on it, to list those relations under the diagram: which function reads, writes, starts or runs on what, and the file and line where it was found, or that the config declares it. Press Esc or `Show all` to see every card again.

`serve` listens on `127.0.0.1` (`--port`, a free port by default) and re-analyzes the project whenever a file under the directory of `tailor.config.ts` changes (`node_modules`, `.git` and `.tailor` are ignored); the open viewer picks up the result by itself. When the analysis fails, for example because a function does not bundle, the viewer shows the error with the file it comes from, and `Retry` loads it again. An analysis that takes more than five minutes fails too.

In `tailor studio`, the analysis starts when Studio starts, and the Architecture tab shows its result. Studio does not watch files, so edits appear after `Analyze again` (the button at the top right). If the analysis at start fails or takes more than five minutes, the tab analyzes again when you open it. To read a fixed project before a stuck analysis reaches its five minutes, restart `tailor studio`.

In `tailor studio`, a chosen resolver namespace card, or the Executors or Workflows card, links to the Data flow tab listing its functions, and a chosen TailorDB namespace card links to it listing every table of that namespace. A card for a service defined outside the project has no link. The file `export --html` writes holds both views: a chosen card opens Data flow in the same page, and the links at the top switch between the two. The Data flow tab shows one table at a time:

- the table, with a link to it in the ERD tab (in Studio);
- the functions that write it and read it (with the file and line where the access was found) and the Auth service that uses it as its user profile;
- the executors that run when it changes, by event (create, update, delete), each with what it writes or starts in turn;
- under them, a notice when GraphQL clients can create, update or delete the table directly, since those writes run the same executors.

The list of tables shows how many functions write (`W`) and read (`R`) each one and how many executors it runs, and lists only the tables code uses until you clear `Used by code only`. The selected table, the filter and the card you came from are kept in the URL, so the page can be bookmarked or reloaded. Drag the edge of the list, or focus it and use the arrow keys, to change its width; Studio remembers it, and a double-click restores it.

`Functions` above the list lists the resolvers, executors and workflow jobs instead, and shows one function at a time: what makes it run (the GraphQL operation, the table events or schedule of an executor, the job or function that starts a job), the tables and secrets it reads, the tables it writes with the executors those writes run, what it starts with what that does in turn, and the executors that run after it. Each item links to its table or function, and a function's name on the table screen opens it here.

Both tabs show the local definition regardless of the profile selected in the Studio header, and share one analysis.

## What the graph shows

The graph is the **local definition**, read from your `tailor.config.ts` and function code. It is not the deployed state of a workspace: no command of this plugin contacts a workspace.

- Lines declared in the config (which resolvers an application exposes, what triggers an executor, which IdP an auth service uses, and so on) are drawn solid.
- Lines found in function code are dashed: TailorDB tables read or written through Kysely, secrets read through `secretmanager`, and workflows or jobs started. Only references with a literal table or secret name, or a name held in a constant string variable, are found; a name passed as a parameter or built at run time is recorded on the function as `unresolved` instead, and its card counts the line as not traced.
- Table access is recognized by the method name (`selectFrom`, `insertInto`, `updateTable`, ...) and a static table name; the receiver is not checked to be a Kysely client. A method with the same name on another object (`queue.selectFrom("Order")`) is drawn as a table access too.
- Code in installed dependencies (`node_modules`) is not analyzed; code in the project and in the workspace packages it imports is.
- Workflow jobs that no workflow reaches are not bundled, so their code is not analyzed; the Workflows card counts them as not traced.
- Direct GraphQL access by clients to TailorDB tables is not shown as lines; the Data flow tab notes when a table allows client writes.
- A `tailor.config.ts` defined with `defineWorkspace()` or `defineApp()` (Beta) is not supported yet: the commands stop with `CONFIG_KIND_UNSUPPORTED`.

Run `tailor architecture <command> --help` for the full option reference.
