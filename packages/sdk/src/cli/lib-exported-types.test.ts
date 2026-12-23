import * as path from "pathe";
import {
  isArrayTypeNode,
  isIdentifier,
  isJSDocSignature,
  isParenthesizedTypeNode,
  isTypeReferenceNode,
  isUnionTypeNode,
} from "typescript/ast/is";
import { API, SymbolFlags, TypeFlags } from "typescript/sync";
import { expect, test } from "vitest";
import type { SignatureDeclaration, TypeNode } from "typescript/ast";
import type { Checker, Project, Symbol as TsSymbol, Type, TypeReference } from "typescript/sync";

const sdkRoot = path.resolve(import.meta.dirname, "../..");
const srcRoot = path.join(sdkRoot, "src");

function exportsOf(checker: Checker, project: Project, file: string): TsSymbol[] {
  const sourceFile = project.program.getSourceFile(file);
  const moduleSymbol = sourceFile && checker.getSymbolAtLocation(sourceFile);
  if (!moduleSymbol) throw new Error(`${file} is not a module`);
  return checker
    .getExportsOfModule(moduleSymbol)
    .map((symbol) =>
      symbol.flags & SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol,
    );
}

function declaredInSdk(symbol: TsSymbol, project: Project): boolean {
  return symbol.declarations.some((declaration) => {
    const node = declaration.resolve(project);
    return node && path.normalize(node.getSourceFile().fileName).startsWith(`${srcRoot}/`);
  });
}

test(
  "lib.ts exports every named SDK type that a function it exports takes or returns",
  { timeout: 60_000 },
  () => {
    const libFile = path.join(srcRoot, "cli/lib.ts");
    const configPath = path.join(sdkRoot, "tsconfig.json");
    using api = new API();
    using snapshot = api.createSnapshot({ openProjects: [configPath] });
    const project = snapshot.getConfiguredProject(configPath)!;
    const { checker } = project;
    const exported = new Set(exportsOf(checker, project, libFile));
    const missing = new Set<string>();

    const visit = (type: Type, seen: Set<Type>): void => {
      if (seen.has(type)) return;
      seen.add(type);
      const aliasSymbol = type.getAliasSymbol();
      const named = aliasSymbol ?? type.getSymbol();
      if (named && exported.has(named)) return;
      if (aliasSymbol && declaredInSdk(aliasSymbol, project)) {
        missing.add(aliasSymbol.name);
        return;
      }
      if (type.isUnionType()) {
        for (const member of type.getTypes()) visit(member, seen);
        return;
      }
      if (type.flags & TypeFlags.TypeParameter) return;
      const symbol = type.getSymbol();
      if (symbol?.name === "Promise" || checker.isArrayType(type)) {
        for (const argument of checker.getTypeArguments(type as TypeReference)) {
          visit(argument, seen);
        }
        return;
      }
      if (symbol && !symbol.name.startsWith("__") && declaredInSdk(symbol, project))
        missing.add(symbol.name);
    };

    const visitAnnotation = (node: TypeNode | undefined): void => {
      if (!node) return;
      if (isUnionTypeNode(node)) {
        for (const member of node.types) visitAnnotation(member);
        return;
      }
      if (isArrayTypeNode(node) || isParenthesizedTypeNode(node)) {
        visitAnnotation(isArrayTypeNode(node) ? node.elementType : node.type);
        return;
      }
      if (!isTypeReferenceNode(node)) return;
      const name = isIdentifier(node.typeName) ? node.typeName.text : undefined;
      if (name === "Promise" || name === "Array" || name === "ReadonlyArray") {
        for (const argument of node.typeArguments ?? []) visitAnnotation(argument);
        return;
      }
      const referenced = checker.getSymbolAtLocation(node.typeName);
      const symbol =
        referenced && referenced.flags & SymbolFlags.Alias
          ? checker.getAliasedSymbol(referenced)
          : referenced;
      if (!symbol || symbol.flags & SymbolFlags.TypeParameter) return;
      if (declaredInSdk(symbol, project) && !exported.has(symbol)) missing.add(symbol.name);
    };

    for (const symbol of exported) {
      if (!(symbol.flags & (SymbolFlags.Function | SymbolFlags.Variable))) continue;
      const type = checker.getTypeOfSymbol(symbol);
      for (const signature of type.getCallSignatures()) {
        for (const parameter of signature.getParameters()) {
          visit(checker.getNonNullableType(checker.getTypeOfSymbol(parameter)), new Set());
        }
        visit(signature.getReturnType(), new Set());
        const declaration = signature.declaration?.resolve(project) as
          | SignatureDeclaration
          | undefined;
        if (declaration && !isJSDocSignature(declaration)) {
          for (const parameter of declaration.parameters) visitAnnotation(parameter.type);
          visitAnnotation(declaration.type);
        }
      }
    }

    expect([...missing].toSorted()).toEqual([]);
  },
);
