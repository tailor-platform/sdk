---
"@tailor-platform/sdk": patch
---

`tailor deploy` and the programmatic `apply()` now stop with `DEPLOY_RESOURCE_NAMESPACE_UNDECLARED` when an executor's record or resolver-executed trigger subscribes to a TailorDB table or resolver that another config in the same deploy defines in a namespace the subscribing config does not declare `external`. The suggestion names the namespace and the config to declare it in, such as `Add "supplier-api": { external: true } under resolver in buyer/tailor.config.ts.` A trigger that names no namespace, in a config that also declares an external namespace whose owner is not in the deploy, still asks to add that owner to `--config` first. Before, a trigger that named the namespace failed with `DEPLOY_RESOURCE_NOT_FOUND`, saying the namespace does not define the resource, and one that named none failed with `EVENT_SUBSCRIPTION_OWNER_NOT_FOUND`, saying no config in the deploy declares it and to check the name.
