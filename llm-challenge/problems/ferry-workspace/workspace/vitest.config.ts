import { tailorRuntime } from "@tailor-platform/sdk/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [tailorRuntime()],
  // Each test file starts its own PGlite, which takes more than 1 GB of memory.
  test: { environment: "tailor-runtime", fileParallelism: false },
});
