import { tailorRuntime } from "@tailor-platform/sdk/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [tailorRuntime()],
  // Every file that starts PGlite needs over 1 GB, so the files run one at a time.
  test: { environment: "tailor-runtime", fileParallelism: false },
});
