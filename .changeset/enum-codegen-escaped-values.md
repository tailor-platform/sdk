---
"@tailor-platform/sdk": patch
---

Fix `enumConstantsPlugin` and `kyselyTypePlugin` writing enum values into the generated code unescaped. A value containing a double quote, a backslash, or a line break gave a file that does not compile or a constant and column type holding a different value (`"C:\temp"` was read back with a tab), and a value named `__proto__` was missing from the generated constant.
