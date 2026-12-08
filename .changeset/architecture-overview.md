---
"@tailor-platform/sdk-plugin-architecture": minor
---

The architecture viewer (the Architecture tab of `tailor studio`, `tailor architecture serve` and `export --html`) now shows the overall picture only: one card per service, with all executors as one card (how many there are and how many run on table changes) and all workflows as one card (how many workflows and jobs), and the lines between services. The per-table, per-resolver and per-job rows, the details panel, the search box and the line filter are gone, so the page reads at a glance. A legend of the kinds shown and of the two line styles sits above the diagram, and `Refresh` is now the `Analyze again` button.
