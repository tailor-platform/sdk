import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { createBlockPlugin } from "../plugin";

const here = dirname(fileURLToPath(import.meta.url));
// `@/` target = SDK src root (two levels up); mock.ts and its deps use `@/` imports.
const sdkSrc = resolve(here, "../..");

export default defineConfig({
  plugins: [createBlockPlugin()],
  resolve: { alias: { "@": sdkSrc } },
  test: {
    watch: false,
    environment: resolve(here, "../environment.ts"),
    setupFiles: [resolve(here, "fixtures/user-setup-probe.ts"), resolve(here, "../setup.ts")],
    include: ["./**/*.test.ts"],
    root: here,
    // What `tailorRuntime({ config })` sets per project; the plugin is not used here.
    env: {
      __TAILOR_RUNTIME_CONFIG: resolve(here, "fixtures/tailor.config.ts"),
      __TAILOR_RUNTIME_DATE_DEFAULT: "temporal",
      __TAILOR_RUNTIME_DECIMAL_DEFAULT: "decimal",
      __TAILOR_PLATFORM_BUNDLE_DATE_DEFAULT: "temporal",
      __TAILOR_PLATFORM_BUNDLE_DECIMAL_DEFAULT: "decimal",
      __TAILOR_PLATFORM_BUNDLE_KYSELY_TEMPORAL: "true",
    },
  },
});
