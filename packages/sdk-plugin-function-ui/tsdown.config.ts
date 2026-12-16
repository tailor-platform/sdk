import { readFileSync } from "node:fs";
import path from "node:path";
import { parseJSONC } from "confbox/jsonc";
import { defineConfig } from "tsdown";

const tsconfig = "./tsconfig.json";

const { include: tsconfigInclude } = parseJSONC<{ include: string[] }>(
  readFileSync(path.join(import.meta.dirname, tsconfig), "utf8"),
  { allowTrailingComma: true },
);

export default defineConfig({
  entry: ["src/cli.ts", "src/index.ts", "src/worker.ts"],
  dts: {
    tsc: { eager: true },
    // rolldown-plugin-dts builds another whole program for each emitted file that is not a root.
    tsconfigRaw: { include: [...tsconfigInclude, "../shared/src/**/*.ts"] },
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
