import { defineConfig } from "tsdown";

const tsconfig = "./tsconfig.json";

export default defineConfig({
  entry: ["src/index.ts", "src/run-worker.ts", "src/catalog-worker.ts"],
  dts: {
    tsconfig: "./tsconfig.build.json",
  },
  format: ["esm"],
  target: "node22",
  platform: "node",
  clean: true,
  outDir: "dist",
  tsconfig,
  deps: { neverBundle: [/^@tailor-platform\/sdk$/, /^@tailor-platform\/sdk\//] },
  outExtensions: () => ({
    js: ".js",
  }),
});
