# @tailor-platform/sdk-plugin-architecture

## 0.1.0

### Minor Changes

- [#3409](https://github.com/tailor-platform/sdk/pull/3409) [`8fdbef1`](https://github.com/tailor-platform/sdk/commit/8fdbef19b8bf12bd9dd922335f05aa41d93dea7c) Thanks [@jackchuka](https://github.com/jackchuka)! - Added `@tailor-platform/sdk-plugin-architecture`, a Tailor CLI plugin that provides `tailor architecture export` and `tailor architecture serve` (beta). `export` prints the graph of an application's resources and how they use each other as JSON, or as a self-contained HTML viewer with `--html`, and writes to a file with `-o`. `serve` serves the viewer locally and updates it when project files change, running one analysis at a time; when the analysis fails, the viewer shows the error and the file it comes from. Functions whose code was not analyzed, such as jobs no workflow reaches, are flagged instead of shown without dependencies. Services declared `external` are shown as defined outside the project. The plugin also provides the Architecture tab of `tailor studio`. `tailor architecture` now suggests installing it when it is not installed.

### Patch Changes

- Updated dependencies [[`d08f9a5`](https://github.com/tailor-platform/sdk/commit/d08f9a5c7460b519416481c53308df45339e5634), [`8fdbef1`](https://github.com/tailor-platform/sdk/commit/8fdbef19b8bf12bd9dd922335f05aa41d93dea7c), [`5deb77b`](https://github.com/tailor-platform/sdk/commit/5deb77b341589dcf2f58ba7aac322e0598e16ef2), [`7af6c2e`](https://github.com/tailor-platform/sdk/commit/7af6c2e3c442d8ce302292a3180e2a7461b2cca6), [`69fcebc`](https://github.com/tailor-platform/sdk/commit/69fcebca9b67cb274c537f5425dfb5cb3081c82b), [`edfbc0f`](https://github.com/tailor-platform/sdk/commit/edfbc0f70cb0cc2e5f82fb568fabff2a3f675654), [`e974902`](https://github.com/tailor-platform/sdk/commit/e9749024a8cea39dc8f8118d597b3dd65bc738f2)]:
  - @tailor-platform/sdk@2.53.0
