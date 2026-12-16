---
"@tailor-platform/sdk-plugin-seed": patch
"@tailor-platform/sdk-plugin-setup": patch
"@tailor-platform/sdk-plugin-tailordb-erd": patch
"@tailor-platform/sdk-plugin-function-ui": patch
---

`tailor seed`, `tailor setup`, and `tailor tailordb erd` print the lines the SDK functions they call no longer print, such as the generated type definitions, the app ids `tailor setup` records, and the upload progress of `tailor tailordb erd deploy`, so their output is unchanged. `tailor function ui` no longer prints that it is checking a script's schema snapshot. The line about the generated type definitions now follows the warnings that loading the TailorDB types prints, is not printed when loading fails, and prints a failure's message without the `Error:` prefix.
