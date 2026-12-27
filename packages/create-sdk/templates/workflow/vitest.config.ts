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
      {
        test: {
          name: { label: "e2e", color: "green" },
          include: ["e2e/**/*.test.ts"],
          globalSetup: "e2e/globalSetup.ts",
          testTimeout: 60_000,
        },
      },
    ],
  },
});
