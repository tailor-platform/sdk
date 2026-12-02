---
"@tailor-platform/sdk": minor
---

`@tailor-platform/sdk/cli` now exports `analyzeApplication` (beta), which returns a graph of an application's resources and how they use each other, together with its types `AppGraph`, `GraphNode`, `GraphEdge`, `NodeKind`, `Relation`, `SourceRef`, and `AnalyzeApplicationOptions`. The graph combines what `tailor.config.ts` declares with what function code does: TailorDB tables read or written through Kysely, secrets read through `secretmanager`, and workflows or jobs started with `.start()` or through `workflow` from `@tailor-platform/sdk/runtime`. Each edge found in code points to the project file and line it came from, and references the analysis cannot resolve statically are listed on the function. Functions are bundled locally as `tailor deploy` bundles them, sharing its bundle cache; no workspace is contacted. A config defined with `defineWorkspace()` or `defineApp()` is not supported yet.
