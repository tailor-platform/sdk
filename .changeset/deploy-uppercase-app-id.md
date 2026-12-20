---
"@tailor-platform/sdk": patch
---

Fix `tailor deploy` failing for an application whose `id` is a UUID written in uppercase. The config and `.github/tailor.lock` accept such an id, but deploy wrote it as it stood into the `sdk-app-id` label, which the Platform rejects (`labels.sdk-app-id: does not match regex pattern`), possibly after the application was already created. Deploy now labels resources with the id in lowercase. An id whose letter case was changed after a deploy also keeps owning the resources deployed with it, so `tailor remove` removes them and the next deploy no longer reports them as another application's. An application that subscribes to the events of another config in the same deploy still needs its `id` in lowercase, and deploy says so before it changes anything.
