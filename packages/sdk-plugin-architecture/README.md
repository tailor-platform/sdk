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

In `tailor studio`, a chosen resolver namespace card, or the Executors or Workflows card, links to the Data flow tab listing its functions, and a chosen TailorDB namespace card links to it listing every table of that namespace. A card for a service defined outside the project has no link. The file `export --html` writes holds both views: a chosen card opens Data flow in the same page, and the links at the top switch between the two. The Data flow tab shows one table or function at a time. For a table:

- the table, with a link to it in the ERD tab (in Studio). `GraphQL CRUD` beside its name lights the operations `gqlOperations` enables on it, which the diagram of the code does not show (permissions still apply to each);
- a diagram of the flow through it, drawn from left to right: on the left what writes the table, what starts those functions and the tables they read, on the right the functions that read it or run when it changes and what they write and start.

In the diagram:

- Lines with the same label from boxes that all lead to the same boxes are drawn as one. Other lines take their own way through the gaps between columns and enter a box at their own height, though they still cross. Point at a box to fade the lines that are not its own.
- A click on a box, or Space on a focused one, keeps its lines lit. Double-click the box to move to that table or function, or ⌘/Ctrl-click it to open that in a new tab.
- The box of the selected table or function stays in view as the diagram scrolls down, with its lines following it.
- It draws what is up to two steps from the table on each side, and six next steps from one box. A function that starts another can put them in one more column. A box with more has a button such as `+30 →` or `← +3` that draws the next twenty of them, one step further from that box, and a `−` button that hides them again. What was opened is kept in the URL.
- A function that reads and writes the table is on its left, with what starts it. When it also has other results, it is drawn on the right too, leading to them.
- An executor on the events of a workflow or its jobs is led to by `on start`, `on completion`, `on job start` and the like. One on the events of a whole workflow is led to from a box for that workflow, which sits between what starts it and its main job. Where only the main job side of that box is drawn, the box notes the executor.
- The selected table leads to the Auth that keeps its user profiles in it, and the secrets the selected function reads lead to it.
- A dashed line may not be taken. It leads to an executor that runs on some table changes only, when code writes that table, since the analysis does not tell which kind of change a write makes. It also leads to an executor on the job events of a workflow from a job that another workflow runs too, and from a selected function that picks one of several others to each of them (`runs one of`).
- A step back into the flow is marked on the box it starts from (`↺ writes Order`) instead of drawn as a line. So is a step between boxes already drawn whose line is left out: a read, write or table change that would push a box further from the selected one, a start that would push one more than a column past the farthest box, or a step from a box before the selected one straight to a box after it (`→ starts ship`). The `?` button beside the heading of the diagram says what each mark in it means. A long name takes two lines, in smaller text if that is what it takes to show all of it. A note too long for the box says how many it names instead, such as `↺ read by 2 functions`. A mark that stands for a line that would be dashed ends in `(maybe)`. A box cuts off what still does not fit; hover or focus it to read all of it, with the `description` of its table, resolver or executor.
- A function that runs the code of two or more other files that define functions, such as an executor that picks one of several conversions by an argument, has what it does in any file but its own drawn as dashed lines, a helper that defines no function included, since the analysis cannot tell which of the others a call runs. What it does in its own file is solid. The boxes of those functions say `also run by` it.
- `Tables in flow` leaves a table out, such as a run log that every job writes, so the flow does not pass through it. The browser remembers the choice for the application.

The list of tables shows how many functions write (`W`) and read (`R`) each one and how many executors it runs, and lists only the tables code uses until you clear `Used by code only`. The selected table, the filter and the card you came from are kept in the URL, so the page can be bookmarked or reloaded. Drag the edge of the list, or focus it and use the arrow keys, to change its width; Studio remembers it, and a double-click restores it.

`Functions` above the list lists the resolvers, executors and workflow jobs instead, and shows one function at a time, with the same diagram around it, where a table it reads and writes is on both sides.

Both tabs show the local definition regardless of the profile selected in the Studio header, and share one analysis.

## What the graph shows

The graph is the **local definition**, read from your `tailor.config.ts` and function code. It is not the deployed state of a workspace: no command of this plugin contacts a workspace.

- On the Architecture tab, lines declared in the config (which resolvers an application exposes, what triggers an executor, which IdP an auth service uses, and so on) are drawn solid.
- On the Architecture tab, lines found in function code are dashed: TailorDB tables read or written through Kysely, secrets read through `secretmanager`, and workflows or jobs started. Only references with a literal table or secret name, or a name held in a constant string variable, are found; a name passed as a parameter or built at run time is recorded on the function as `unresolved` instead, and its card counts the line as not traced.
- Table access is recognized by the method name (`selectFrom`, `insertInto`, `updateTable`, ...) and a static table name; the receiver is not checked to be a Kysely client. A method with the same name on another object (`queue.selectFrom("Order")`) is drawn as a table access too.
- Code in installed dependencies (`node_modules`) is not analyzed; code in the project and in the workspace packages it imports is.
- Workflow jobs that no workflow reaches are not bundled, so their code is not analyzed; the Workflows card counts them as not traced.
- Direct GraphQL access by clients to TailorDB tables is not shown as lines; the Data flow tab shows which GraphQL operations are enabled on a table.
- A `tailor.config.ts` defined with `defineWorkspace()` or `defineApp()` (Beta) is not supported yet: the commands stop with `CONFIG_KIND_UNSUPPORTED`.

Run `tailor architecture <command> --help` for the full option reference.
