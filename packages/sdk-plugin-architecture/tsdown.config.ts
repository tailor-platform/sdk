import { cpSync } from "node:fs";
import path from "node:path";
import { defineConfig } from "tsdown";

const viewerAssetsDir = path.resolve("dist/viewer-assets");

export default defineConfig([
  {
    entry: ["src/cli.ts", "src/index.ts", "src/ui.ts", "src/data-flow-ui.ts"],
    dts: true,
    format: ["esm"],
    target: "node22",
    platform: "node",
    clean: ["dist/**", "!dist/viewer-assets/**"],
    outDir: "dist",
    tsconfig: "./tsconfig.json",
    deps: { neverBundle: [/^@tailor-platform\/sdk$/, /^@tailor-platform\/sdk\//] },
    outExtensions: () => ({
      js: ".js",
    }),
  },
  {
    entry: { viewer: "viewer/main.ts" },
    format: ["esm"],
    platform: "browser",
    clean: ["dist/viewer-assets/**"],
    dts: false,
    outDir: viewerAssetsDir,
    tsconfig: "./tsconfig.json",
    outExtensions: () => ({
      js: ".js",
    }),
    onSuccess: () => {
      for (const file of ["index.html", "styles.css"]) {
        cpSync(path.resolve("viewer", file), path.join(viewerAssetsDir, file));
      }
    },
  },
]);
