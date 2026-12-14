import path from "node:path";
import { defineConfig } from "tsdown";
import ts from "typescript";

const tsconfig = "./tsconfig.json";

const { config: tsconfigJson, error: tsconfigError } = ts.readConfigFile(
  path.join(import.meta.dirname, tsconfig),
  (file) => ts.sys.readFile(file),
);
if (tsconfigError) {
  throw new Error(
    `${tsconfig}: ${ts.flattenDiagnosticMessageText(tsconfigError.messageText, "\n")}`,
  );
}
const tsconfigInclude = (tsconfigJson as { include: string[] }).include;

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
