import { defineConfig } from "vitest/config";
import { tailorRuntime } from "@tailor-platform/sdk/vitest";

export default defineConfig({
  test: {
    watch: false,
    projects: [
      {
        plugins: [tailorRuntime()],
        test: {
          name: { label: "unit", color: "blue" },
          environment: "tailor-runtime",
          include: ["src/**/*.test.ts", "migrations/**/*.test.ts"],
        },
      },
    ],
  },
});
