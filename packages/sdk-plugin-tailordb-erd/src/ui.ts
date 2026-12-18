import { fileURLToPath } from "node:url";
import { runFreshErdExport } from "./serve";
import { createErdUiHandler } from "./ui-handler";

const CLI_ENTRY = fileURLToPath(new URL("../bin/cli.mjs", import.meta.url));

export default createErdUiHandler({
  exportViewer: (outputDir, signal) =>
    runFreshErdExport({ cliEntry: CLI_ENTRY, outputDir, ...(signal ? { signal } : {}) }),
});
