import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          include: ["{src,viewer}/**/?(*.)+(spec|test).ts"],
          exclude: ["**/node_modules/**", "**/dist/**"],
        },
      },
    ],
    watch: false,
  },
});
