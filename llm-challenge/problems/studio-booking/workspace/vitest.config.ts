import { tailorRuntime } from "@tailor-platform/sdk/vitest";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [tailorRuntime()],
  test: { environment: "tailor-runtime" },
});
