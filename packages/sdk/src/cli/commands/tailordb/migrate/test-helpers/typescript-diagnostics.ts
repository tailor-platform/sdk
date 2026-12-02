import * as path from "pathe";
import ts from "typescript";
import { typeCheckDiagnostics } from "#/utils/test-helpers/type-check";

const packageRoot = path.resolve(import.meta.dirname, "../../../../../..");

export function getTypeScriptDiagnostics(
  filePath: string,
): readonly { code: number; messageText: string }[] {
  return typeCheckDiagnostics([filePath], {
    paths: {
      "@tailor-platform/sdk": [path.join(packageRoot, "src/configure/index.ts")],
      "@tailor-platform/sdk/kysely": [path.join(packageRoot, "src/kysely/index.ts")],
      "@tailor-platform/sdk/vitest": [path.join(packageRoot, "src/vitest/index.ts")],
      "@electric-sql/pglite": [path.join(packageRoot, "node_modules/@electric-sql/pglite")],
      vitest: [path.join(packageRoot, "node_modules/vitest")],
    },
  })
    .filter((diagnostic) => diagnostic.file?.fileName === filePath)
    .map((diagnostic) => ({
      code: diagnostic.code,
      messageText: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    }));
}
