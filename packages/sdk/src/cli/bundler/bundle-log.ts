import { CLIError } from "#/cli/errors/errors";
import { getNodeBuiltinMessage, isNodeBuiltinImport } from "#/utils/node-builtins";
import type * as rolldown from "rolldown";

// rolldown externalizes an import it cannot resolve and reports it as a
// warning, so a bundle that still contains the bare specifier would otherwise
// deploy as a success and only fail once the platform runs it. `logLevel`
// cannot stay `"silent"` here: rolldown's level gate drops warnings before
// `onLog` is ever consulted, so the escalation only sees the log at `"warn"`.
// Every other log stays suppressed by never delegating to `defaultHandler`.
const ESCALATED_LOG_CODE = "UNRESOLVED_IMPORT";

export interface BundleLogOptions {
  /** Absolute path of the tsconfig handed to rolldown, when one was resolved. */
  tsconfig?: string | undefined;
}

interface BundleLogRolldownOptions {
  logLevel: "warn";
  onLog: NonNullable<rolldown.InputOptions["onLog"]>;
}

export interface BundleLog {
  options: BundleLogRolldownOptions;
  /**
   * Throw when an import could not be resolved.
   * @param chunk - Built chunk; when given, a Node built-in that tree-shaking removed from it is accepted
   */
  assertAllResolved(chunk?: Pick<rolldown.OutputChunk, "imports" | "dynamicImports">): void;
}

/**
 * Collect unresolved imports while keeping every other rolldown log suppressed.
 * @param options - Context used to explain which tsconfig was in effect
 * @returns Rolldown options and a post-build assertion
 */
export function createBundleLog(options: BundleLogOptions = {}): BundleLog {
  const unresolvedImports = new Map<string, rolldown.RollupLog>();
  return {
    options: {
      logLevel: "warn",
      onLog: (_level, log) => {
        if (log.code !== ESCALATED_LOG_CODE) return;
        unresolvedImports.set(JSON.stringify([log.exporter, log.id]), log);
      },
    },
    assertAllResolved(chunk) {
      const logs = [...unresolvedImports.values()].filter(({ exporter }) => {
        if (!chunk || exporter === undefined || !isNodeBuiltinImport(exporter)) return true;
        return chunk.imports.includes(exporter) || chunk.dynamicImports.includes(exporter);
      });
      if (logs.length > 0) throw unresolvedImportError(logs, options.tsconfig);
    },
  };
}

function unresolvedImportError(logs: rolldown.RollupLog[], tsconfig: string | undefined): Error {
  const imports = logs.map(formatUnresolvedImport);
  const message =
    imports.length === 1
      ? `Could not resolve ${imports[0]}.`
      : `Could not resolve ${imports.length} imports.`;
  const details = imports.length === 1 ? undefined : imports.map((item) => `- ${item}`).join("\n");
  const suggestion = unresolvedImportSuggestion(logs, tsconfig);
  return CLIError({
    code: "UNRESOLVED_IMPORT",
    message,
    details,
    suggestion,
  });
}

function unresolvedImportSuggestion(
  logs: rolldown.RollupLog[],
  tsconfig: string | undefined,
): string {
  const nodeSuggestions = logs
    .map((log) => log.exporter)
    .filter((specifier): specifier is string => specifier !== undefined)
    .filter(isNodeBuiltinImport)
    .map(getNodeBuiltinMessage);
  const hasOtherImports = logs.some(
    (log) => log.exporter === undefined || !isNodeBuiltinImport(log.exporter),
  );
  const pathSuggestion = tsconfig
    ? `Check that each import path is correct, and that a \`compilerOptions.paths\` entry covering it is declared in the importing file's own tsconfig.json or an ancestor. The build used "${tsconfig}".`
    : "No tsconfig.json was found, so `compilerOptions.paths` aliases were not applied. Add a tsconfig.json declaring the aliases these files import.";
  return [...new Set([...nodeSuggestions, ...(hasOtherImports ? [pathSuggestion] : [])])].join(
    "\n",
  );
}

function formatUnresolvedImport(log: rolldown.RollupLog): string {
  const specifier = log.exporter ?? "an imported module";
  // A virtual entry's id carries a leading `\0`, which renders as a stray
  // control character; name the bundler's generated entry instead.
  const importerId = log.id?.startsWith("\0")
    ? `a generated entry (${log.id.slice(1)})`
    : log.id && `"${log.id}"`;
  const importer = importerId ? ` imported from ${importerId}` : "";
  return `"${specifier}"${importer}`;
}
