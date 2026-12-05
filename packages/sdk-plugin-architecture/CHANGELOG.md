# @tailor-platform/sdk-plugin-architecture

## 0.1.1

### Patch Changes

- Close detection gaps and harden `tailor architecture serve` in the architecture analysis. `analyzeApplication` now follows a platform service destructured from the global, such as `const { secretmanager } = globalThis.tailor`, including when the bundled function declares it with `let`. A subquery used as the table of `selectFrom` or a join no longer produces an unresolved warning for the outer call when the subquery is a literal table read, and each element of a table array is judged on its own. Lateral joins, `updateTable().from()` and `deleteFrom().using()` are not traced, because the Platform rejects them. `tailor architecture serve` answers only requests addressed to the local host, so another site cannot read the graph, and it watches shared code outside the config directory, including files that are deleted and recreated. An occupied port now ends the command instead of leaving a watcher running, and a `console.log` in a user module no longer breaks the analysis. The viewer keeps a code-found edge next to a config edge between the same endpoints and shows the parent next to a search result's name.
- Updated dependencies [[`230e062`](https://github.com/tailor-platform/sdk/commit/230e0629eaf3ea97782de0fb9323ba790ebcde9b), [`dd0848b`](https://github.com/tailor-platform/sdk/commit/dd0848b1477a4e90ea1be1ce50ebbdb642e56b31), [`fd2f239`](https://github.com/tailor-platform/sdk/commit/fd2f2394013993343366d154922ced4a9fdf4207), [`b47ecbb`](https://github.com/tailor-platform/sdk/commit/b47ecbb1c7c95e0fd6a7483428218e47e22f4414), [`b4fe72b`](https://github.com/tailor-platform/sdk/commit/b4fe72b9902f77057ff2e1b76b306eefda156129), [`8aa9e16`](https://github.com/tailor-platform/sdk/commit/8aa9e1689358b8cfcae49f530159b537e95dd9f3), [`adafc86`](https://github.com/tailor-platform/sdk/commit/adafc86df7619fe12903ab7c72209ac5894aabcb), [`1298348`](https://github.com/tailor-platform/sdk/commit/1298348c2cb0777e5bbd6518041d54d90f14dd98)]:
  - @tailor-platform/sdk@2.54.0

## 0.1.0

### Minor Changes

- [#3409](https://github.com/tailor-platform/sdk/pull/3409) [`8fdbef1`](https://github.com/tailor-platform/sdk/commit/8fdbef19b8bf12bd9dd922335f05aa41d93dea7c) Thanks [@jackchuka](https://github.com/jackchuka)! - Added `@tailor-platform/sdk-plugin-architecture`, a Tailor CLI plugin that provides `tailor architecture export` and `tailor architecture serve` (beta). `export` prints the graph of an application's resources and how they use each other as JSON, or as a self-contained HTML viewer with `--html`, and writes to a file with `-o`. `serve` serves the viewer locally and updates it when project files change, running one analysis at a time; when the analysis fails, the viewer shows the error and the file it comes from. Functions whose code was not analyzed, such as jobs no workflow reaches, are flagged instead of shown without dependencies. Services declared `external` are shown as defined outside the project. The plugin also provides the Architecture tab of `tailor studio`. `tailor architecture` now suggests installing it when it is not installed.

### Patch Changes

- Updated dependencies [[`d08f9a5`](https://github.com/tailor-platform/sdk/commit/d08f9a5c7460b519416481c53308df45339e5634), [`8fdbef1`](https://github.com/tailor-platform/sdk/commit/8fdbef19b8bf12bd9dd922335f05aa41d93dea7c), [`5deb77b`](https://github.com/tailor-platform/sdk/commit/5deb77b341589dcf2f58ba7aac322e0598e16ef2), [`7af6c2e`](https://github.com/tailor-platform/sdk/commit/7af6c2e3c442d8ce302292a3180e2a7461b2cca6), [`69fcebc`](https://github.com/tailor-platform/sdk/commit/69fcebca9b67cb274c537f5425dfb5cb3081c82b), [`edfbc0f`](https://github.com/tailor-platform/sdk/commit/edfbc0f70cb0cc2e5f82fb568fabff2a3f675654), [`e974902`](https://github.com/tailor-platform/sdk/commit/e9749024a8cea39dc8f8118d597b3dd65bc738f2)]:
  - @tailor-platform/sdk@2.53.0
