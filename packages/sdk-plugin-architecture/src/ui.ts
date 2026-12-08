import { analyzeInChildProcess } from "./fresh-analysis";
import { createArchitectureUiHandler } from "./ui-handler";

export default createArchitectureUiHandler({
  analyzeOnStart: true,
  analyze: (signal) => analyzeInChildProcess(signal ? { signal } : {}),
});
