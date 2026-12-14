import { analyzeInChildProcess } from "./fresh-analysis";
import { createArchitectureUiHandlers } from "./ui-handler";

export const studioHandlers = createArchitectureUiHandlers({
  analyzeOnStart: true,
  analyze: (signal) => analyzeInChildProcess(signal ? { signal } : {}),
});
