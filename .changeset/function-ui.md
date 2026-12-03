---
"@tailor-platform/sdk-plugin-function-ui": minor
---

Add `@tailor-platform/sdk-plugin-function-ui`, a CLI plugin that runs a function from the browser with `tailor function ui`, on its own and without `tailor studio`.

The page runs a function the way `tailor function run --watch` does, and shows each run as a card with its status, execution ID, logs, result and error. The function lives in `.tailor/studio/function.ts` (or the file given as the argument) and its JSON5 argument in `.tailor/studio/<name>.arg.json5`, so the page, your editor and an AI agent can all change them and the page follows. `.tailor/studio/function.result.json` records what the watch is doing and what the last runs returned, so an agent can read the outcome of an edit without a browser, and a `TailorErrors` about the argument underlines the value it points at in the page. The watch belongs to the server and runs against the workspace of `--profile`; `--watch` starts it as soon as the server is up. `--watch` starts the first run without any request, and edits from an editor or an agent start runs while the watch is on; the requests that start or stop the watch or write the files are accepted only from the page itself. The watch runs in a worker thread, so project code that calls `process.exit()` ends the watch and not the server.
