---
"@tailor-platform/sdk-plugin-studio": minor
"@tailor-platform/sdk-plugin-tailordb-erd": minor
"@tailor-platform/sdk-plugin-architecture": patch
"@tailor-platform/sdk-plugin-function-ui": patch
---

`tailor studio` and its ERD, Architecture and Function run tabs now share one look, in light and dark. Switch the theme from the appearance button in the Studio header; every open tab follows it, and a viewer opened on its own follows the OS setting. The header shows the selected profile and workspace as one button that also creates profiles, and each tab has its own icon in the sidebar. The header shows the Tailor mark, and the sidebar starts open. Every tab's side panel lays out a selection the same way: what it is, any notices, its key facts, then what it references and what references it, using the same words across tabs (Table, Field, References, Referenced by, Succeeded, Failed). The ERD viewer gains a light theme, shows all fields by default at a readable zoom, larger text in table nodes, and a schema overview when nothing is selected. The Architecture tab keeps its legend in view and scrolls the diagram on its own. On phone-sized screens the tab list moves behind a menu button and every tab fits the width. Update the four packages together to get a consistent look.
