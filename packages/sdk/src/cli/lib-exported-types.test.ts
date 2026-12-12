import * as path from "pathe";
import ts from "typescript";
import { expect, test } from "vitest";

const sdkRoot = path.resolve(import.meta.dirname, "../..");
const srcRoot = path.join(sdkRoot, "src");

function compilerOptions(): ts.CompilerOptions {
  const configPath = path.join(sdkRoot, "tsconfig.json");
  const { config } = ts.readConfigFile(configPath, (file) => ts.sys.readFile(file));
  return ts.parseJsonConfigFileContent(config, ts.sys, sdkRoot).options;
}

function exportsOf(checker: ts.TypeChecker, program: ts.Program, file: string): ts.Symbol[] {
  const sourceFile = program.getSourceFile(file);
  const moduleSymbol = sourceFile && checker.getSymbolAtLocation(sourceFile);
  if (!moduleSymbol) throw new Error(`${file} is not a module`);
  return checker
    .getExportsOfModule(moduleSymbol)
    .map((symbol) =>
      symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol,
    );
}

function declaredInSdk(symbol: ts.Symbol): boolean {
  return (
    symbol.declarations?.some((declaration) => {
      const file = path.normalize(declaration.getSourceFile().fileName);
      return file.startsWith(`${srcRoot}/`);
    }) ?? false
  );
}

test("lib.ts exports every named type its programmatic API functions take or return", () => {
  const libFile = path.join(srcRoot, "cli/lib.ts");
  const program = ts.createProgram([libFile], compilerOptions());
  const checker = program.getTypeChecker();
  const exported = new Set(exportsOf(checker, program, libFile));
  const missing = new Set<string>();

  const visit = (type: ts.Type, seen: Set<ts.Type>): void => {
    if (seen.has(type)) return;
    seen.add(type);
    const named = type.aliasSymbol ?? type.getSymbol();
    if (named && exported.has(named)) return;
    if (type.aliasSymbol && declaredInSdk(type.aliasSymbol)) {
      missing.add(type.aliasSymbol.name);
      return;
    }
    if (type.isUnion()) {
      for (const member of type.types) visit(member, seen);
      return;
    }
    if (type.flags & ts.TypeFlags.TypeParameter) return;
    const symbol = type.getSymbol();
    if (symbol?.name === "Promise" || checker.isArrayType(type)) {
      for (const argument of checker.getTypeArguments(type as ts.TypeReference)) {
        visit(argument, seen);
      }
      return;
    }
    if (symbol && !symbol.name.startsWith("__") && declaredInSdk(symbol)) missing.add(symbol.name);
  };

  for (const symbol of exported) {
    if (!(symbol.flags & (ts.SymbolFlags.Function | ts.SymbolFlags.Variable))) continue;
    const type = checker.getTypeOfSymbol(symbol);
    for (const signature of type.getCallSignatures()) {
      for (const parameter of signature.getParameters()) {
        visit(checker.getNonNullableType(checker.getTypeOfSymbol(parameter)), new Set());
      }
      visit(signature.getReturnType(), new Set());
    }
  }

  expect([...missing].toSorted()).toEqual([]);
});
