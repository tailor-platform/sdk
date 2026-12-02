---
"@tailor-platform/sdk": patch
---

Fix `tailor` being killed by `SIGTERM` or Ctrl+C that arrives right as it starts a plugin, which left the plugin running. `tailor` now handles these signals before it starts the plugin.
