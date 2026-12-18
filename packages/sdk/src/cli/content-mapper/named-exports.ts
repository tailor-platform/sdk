import { parseSync } from "oxc-parser";
import { contentMapperReferences } from "#/cli/config/content-mapper-config";
import type { KyselyDeclarations } from "#/plugin/builtin/kysely-type/type-processor";

export interface ProjectTypes {
  envBody?: string | undefined;
  kysely?: KyselyDeclarations | undefined;
  error?: string | undefined;
  kyselyError?: string | undefined;
}

interface OptionDiagnostic {
  path: string[];
  messageText: string;
  code: number;
}

const OPTION_DIAGNOSTIC_CODE = 3;

function renderExports(projects: Map<string, ProjectTypes>): string {
  const imports = new Set<string>();
  const entries: string[] = [];
  for (const [name, project] of projects) {
    const { envBody, kysely } = project;
    for (const entry of kysely?.utilityTypeImports ?? []) imports.add(entry);
    const tables = kysely ? `Namespace: ${kysely.namespaceBody};` : "";
    entries.push(`${JSON.stringify(name)}: { Env: ${envBody}; ${tables} };`);
  }
  const prelude = imports.size
    ? `import { ${[...imports].join(", ")} } from "@tailor-platform/sdk/kysely";`
    : "export {};";
  return `${prelude}
declare module "@tailor-platform/sdk/content-mapper" {
  interface ProjectRegistry {
    ${entries.join("\n")}
  }
}
`;
}

/**
 * Build the type-only exports of the current project and its direct references.
 * @param tsconfigPath - The current project's tsconfig
 * @param options - The options TypeScript passed to the mapper
 * @param local - The current project's evaluated types
 * @param load - Evaluate a referenced project that opted in
 * @returns Source for the named entry point and diagnostics for tsconfig.json
 */
export async function namedExports(
  tsconfigPath: string,
  options: Record<string, unknown> | undefined,
  local: ProjectTypes,
  load: (file: string) => Promise<ProjectTypes>,
) {
  const diagnostics: OptionDiagnostic[] = [];
  const report = (messageText: string, path: string[] = []) => {
    diagnostics.push({ messageText, path, code: OPTION_DIAGNOSTIC_CODE });
  };
  for (const key of Object.keys(options ?? {})) {
    if (key !== "exportName") {
      report(`Unknown content mapper option "${key}". Expected exportName.`, [key]);
    }
  }
  const watchedFiles = new Set<string>();
  const references = contentMapperReferences(tsconfigPath, (file) => watchedFiles.add(file));
  const names = new Map<string, string>();
  const projects = new Map<string, ProjectTypes>();
  for (const entry of [{ tsconfigPath, exportName: options?.exportName }, ...references]) {
    const { exportName: name, tsconfigPath: file } = entry;
    if (name === undefined) continue;
    const own = file === tsconfigPath;
    if (typeof name !== "string" || !name.trim()) {
      report(
        `Invalid exportName in ${file}. Use a non-empty string such as "Orders".`,
        own ? ["exportName"] : [],
      );
      continue;
    }
    const previous = names.get(name);
    if (previous) {
      report(
        `Duplicate exportName "${name}" in ${previous} and ${file}. Choose a unique name for each project.`,
      );
      projects.delete(name);
      continue;
    }
    names.set(name, file);
    const project = own ? local : await load(file);
    const error = project.error ?? project.kyselyError;
    if (error) report(`Cannot export ${name} from ${file}: ${error}`);
    if (project.envBody !== undefined) projects.set(name, project);
  }
  let text = "export {};\n";
  if (projects.size) {
    const source = renderExports(projects);
    const { errors } = parseSync("content-mapper.ts", source);
    if (errors.length) {
      report(
        `Invalid content mapper declarations: ${errors.map((error) => error.message).join(", ")}\n${source}`,
      );
    } else {
      text = source;
    }
  }
  return { text, diagnostics, watchedFiles };
}
