---
"@tailor-platform/sdk-plugin-architecture": patch
---

The Architecture viewer's overview now says why functions were not analyzed. Before, the "N functions were not analyzed" notice only listed their names, so a workflow job that no workflow reaches (for example `archive-data`) looked like a failure. It now reads "No workflow reaches this job, so it is not bundled: archive-data", and lists any other function that was not bundled on its own line.
