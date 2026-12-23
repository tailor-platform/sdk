---
"@tailor-platform/create-sdk": patch
---

The resolver template's test now suppresses the deprecation lint on `attributeList`, which `TailorPrincipal` still requires until v3, so a project created from it passes `lint` after the SDK deprecates `attributeList`.
