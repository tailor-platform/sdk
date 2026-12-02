import ts from "typescript";

export const consumerCompilerOptions = {
  strict: true,
  skipLibCheck: true,
  noEmit: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
} satisfies ts.CompilerOptions;

export function typeCheckDiagnostics(
  rootNames: readonly string[],
  options?: ts.CompilerOptions,
): readonly ts.Diagnostic[] {
  return ts.getPreEmitDiagnostics(
    ts.createProgram(rootNames, { ...consumerCompilerOptions, ...options }),
  );
}
