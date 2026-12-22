import { API, ModuleKind, ModuleResolutionKind, ScriptTarget } from "typescript/sync";
import type { Diagnostic, Program, RawCompilerOptions } from "typescript/sync";

export const consumerCompilerOptions = {
  strict: true,
  skipLibCheck: true,
  noEmit: true,
  target: ScriptTarget.ES2022,
  module: ModuleKind.ESNext,
  moduleResolution: ModuleResolutionKind.Bundler,
} satisfies RawCompilerOptions;

export function typeCheckDiagnostics(
  rootNames: readonly string[],
  options?: RawCompilerOptions,
): readonly Diagnostic[] {
  const api = new API();
  try {
    return programDiagnostics(
      api.createProgram(rootNames, { ...consumerCompilerOptions, ...options }),
    );
  } finally {
    api.close();
  }
}

export function programDiagnostics(program: Program): Diagnostic[] {
  return [
    ...program.getConfigFileParsingDiagnostics(),
    ...program.getProgramDiagnostics(),
    ...program.getSyntacticDiagnostics(),
    ...program.getGlobalDiagnostics(),
    ...program.getSemanticDiagnostics(),
    ...(program.getCompilerOptions().declaration ? program.getDeclarationDiagnostics() : []),
  ];
}
