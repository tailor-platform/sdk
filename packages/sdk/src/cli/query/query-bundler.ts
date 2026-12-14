import * as fs from "node:fs";
import * as path from "pathe";
import * as rolldown from "rolldown";
import { createBundleLog } from "#/cli/bundler/bundle-log";
import { getDistDir } from "#/cli/bundler/dist-dir";
import { FUNCTION_BUNDLE_COMMENT_OPTIONS } from "#/cli/bundler/function-treeshake";
import { platformBundleDefinePlugin } from "#/cli/bundler/platform-bundle-plugin";
import { resolveTSConfigWithFallback } from "#/cli/bundler/resolve-tsconfig";
import { createTsconfigPathsPlugin } from "#/cli/bundler/tsconfig-paths-plugin";
import { createGeneratedEntryResolverPlugin } from "#/cli/bundler/virtual-entry";
import ml from "#/utils/multiline";
import type { QueryEngine } from "#/cli/query/types";

function createSqlEntry(): string {
  return ml /* ts */ `
    import { Kysely, sql, TailordbDialect } from "@tailor-platform/sdk/kysely";

    type QueryInput = {
      namespace: string;
      queries: string[];
    };

    function getDB(namespace: string) {
      const client = new tailordb.Client({ namespace });
      return new Kysely<Record<string, Record<string, unknown>>>({
        dialect: new TailordbDialect(client),
      });
    }

    export async function main(input: QueryInput) {
      const db = getDB(input.namespace);
      const results = [];
      for (const query of input.queries) {
        const result = await sql.raw(query).execute(db);
        const rows = result.rows ?? [];
        if (result.numAffectedRows === undefined) {
          results.push({ rows, rowCount: rows.length });
        } else {
          const affectedRows = Number(result.numAffectedRows);
          results.push({ rows, rowCount: affectedRows, affectedRows });
        }
      }
      if (results.length === 1) {
        return results[0];
      }
      return results;
    }
  `;
}

function createGqlEntry(): string {
  return ml /* ts */ `
    type QueryInput = {
      endpoint: string;
      accessToken: string;
      query: string;
    };

    export async function main(input: QueryInput) {
      const response = await fetch(input.endpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: \`Bearer \${input.accessToken}\`,
        },
        body: JSON.stringify({
          query: input.query,
        }),
      });
      if (!response.ok) {
        const body = await response.json().catch(() => undefined);
        const reason =
          [body]
            .concat(body?.errors)
            .map((entry) => (typeof entry?.message === "string" ? entry.message.trim() : ""))
            .filter(Boolean)
            .join("; ") || \`HTTP \${response.status}\`;
        throw new Error(\`GraphQL request failed: \${reason}\`);
      }

      const json = await response.json();
      return json;
    }
  `;
}

/**
 * Bundle a query executor script for server-side execution.
 * @param engine - Query engine type
 * @param baseDir - Directory to resolve the bundler's tsconfig against
 * @returns Bundled code
 */
export async function bundleQueryScript(engine: QueryEngine, baseDir: string): Promise<string> {
  const outputDir = path.resolve(getDistDir(), "query");
  fs.mkdirSync(outputDir, { recursive: true });

  const entryPath = path.join(outputDir, `query_${engine}.entry.ts`);
  const entryContent = engine === "sql" ? createSqlEntry() : createGqlEntry();
  fs.writeFileSync(entryPath, entryContent);

  const tsconfig = await resolveTSConfigWithFallback(baseDir);

  const bundleLog = createBundleLog({ tsconfig });
  const result = await rolldown.build({
    plugins: [
      createGeneratedEntryResolverPlugin(entryPath, baseDir),
      createTsconfigPathsPlugin(),
      platformBundleDefinePlugin,
    ],
    input: entryPath,
    write: false,
    output: {
      format: "esm",
      sourcemap: false,
      minify: true,
      comments: FUNCTION_BUNDLE_COMMENT_OPTIONS,
      codeSplitting: false,
      globals: {
        tailordb: "tailordb",
      },
    },
    external: engine === "sql" ? ["tailordb"] : [],
    resolve: {
      conditionNames: ["node", "import"],
    },
    tsconfig,
    treeshake: {
      moduleSideEffects: false,
      annotations: true,
      unknownGlobalSideEffects: false,
    },
    ...bundleLog.options,
  } as rolldown.BuildOptions);
  bundleLog.assertAllResolved();

  return result.output[0].code;
}
