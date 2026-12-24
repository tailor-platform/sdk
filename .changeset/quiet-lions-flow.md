---
"@tailor-platform/sdk-plugin-architecture": minor
---

The Data flow tab now draws the flow through the selected table or function from left to right: what leads into it and what follows from it, two steps on each side at first and further from any box you open (twenty next steps at a time, kept in the URL), instead of one step on each side. Tables can be left out of the flow from the diagram. The diagram replaces the lists of functions and executors below the name, and takes the rest of the pane. The box of the selected table or function stays in view as the diagram scrolls down. Hovering or focusing a box shows the `description` of its table, resolver or executor. It also shows the Auth that keeps its user profiles in the selected table and the secrets the selected function reads. The heading of a table lights, among C, R, U and D, the GraphQL operations enabled on it.
