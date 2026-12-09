---
"@tailor-platform/sdk-plugin-function-ui": patch
---

The Function run tab lists the runs of the watch as cards, newest first, each with Succeeded or Failed, its time, its result or error (an argument error as `path: message`), its logs and its execution ID. What the watch is doing now shows in the header next to Run and watch instead of a bar at the bottom, along with the workspace the function runs on and, once it has run, whether it is a resolver, an executor or a workflow job. While no workspace is selected, Run and watch is disabled and the header says how to select one, instead of the button failing when pressed.
