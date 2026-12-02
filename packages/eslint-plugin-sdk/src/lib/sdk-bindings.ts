import {
  type AstCallExpression,
  type AstIdentifier,
  type AstImportDeclaration,
  type AstNode,
  memberName,
  nodeStart,
  unwrapExpression,
} from "./ast.js";
import type { Rule, Scope, SourceCode } from "eslint";

const SDK_CONFIGURE_MODULE = "@tailor-platform/sdk";
const SDK_CLI_MODULE = "@tailor-platform/sdk/cli";
const KYSELY_MODULES = ["kysely", "@tailor-platform/sdk/kysely"];
const SDK_RUNTIME_MODULES = [
  "@tailor-platform/sdk/runtime",
  "@tailor-platform/sdk/runtime/workflow",
];

interface ImportBinding {
  binding: AstIdentifier;
  imported: string;
}

export interface ImportTracker {
  track(node: AstImportDeclaration): void;
  callName(call: AstCallExpression): string | null;
  referenceName(node: AstNode | null | undefined): string | null;
  importedAs(node: AstNode | null | undefined, importedName: string): boolean;
  importedName(node: AstNode | null | undefined): string | null;
  isNamespace(node: AstNode | null | undefined): boolean;
}

export function findVariable(sourceCode: SourceCode, node: AstIdentifier): Scope.Variable | null {
  let scope: Scope.Scope | null = sourceCode.getScope(node);
  while (scope !== null) {
    const variable = scope.set.get(node.name);
    if (variable) return variable;
    scope = scope.upper;
  }
  return null;
}

export function isBindingReference(
  context: Rule.RuleContext,
  node: AstNode | null | undefined,
  binding: AstIdentifier,
): boolean {
  if (node?.type !== "Identifier") return false;
  const variable = findVariable(context.sourceCode, node);
  return (
    variable?.identifiers.some((identifier) => nodeStart(identifier) === nodeStart(binding)) ??
    false
  );
}

function isDeclared(node: object): boolean {
  return "declare" in node && node.declare === true;
}

function isValueDefinition(definition: Scope.Definition): boolean {
  const kind: string = definition.type;
  if (kind === "Type") return false;
  if (
    isDeclared(definition.node) ||
    (definition.parent !== null && isDeclared(definition.parent))
  ) {
    return false;
  }
  if (kind !== "ImportBinding") return true;
  const declaration = definition.parent as { importKind?: string } | null | undefined;
  const specifier = definition.node as { importKind?: string };
  return declaration?.importKind !== "type" && specifier.importKind !== "type";
}

export function isLocalBinding(context: Rule.RuleContext, node: AstIdentifier): boolean {
  const variable = findVariable(context.sourceCode, node);
  return variable?.defs.some(isValueDefinition) ?? false;
}

export function constInitializer(
  context: Rule.RuleContext,
  node: AstNode | null | undefined,
): AstNode | null {
  if (node?.type !== "Identifier") return null;
  const variable = findVariable(context.sourceCode, node);
  const definition = variable?.defs.find(
    (entry) => entry.type === "Variable" && entry.parent.kind === "const",
  );
  return definition?.type === "Variable" ? (definition.node.init ?? null) : null;
}

export function resolveValue(
  context: Rule.RuleContext,
  node: AstNode | null | undefined,
): AstNode | null | undefined {
  let current = unwrapExpression(node);
  const seen = new Set<string>();
  while (current?.type === "Identifier" && !seen.has(current.name)) {
    seen.add(current.name);
    const initializer = constInitializer(context, current);
    if (initializer === null) break;
    current = unwrapExpression(initializer);
  }
  return current;
}

interface SdkChainRoot {
  receiver: string;
  method: string | null;
  call: AstCallExpression;
}

export function sdkChainRoot(
  context: Rule.RuleContext,
  imports: ImportTracker,
  node: AstNode | null | undefined,
): SdkChainRoot | null {
  let current = resolveValue(context, node);
  while (current?.type === "CallExpression") {
    const callee = unwrapExpression(current.callee);
    if (callee?.type !== "MemberExpression" && callee?.type !== "OptionalMemberExpression") {
      return null;
    }
    const receiver = imports.referenceName(callee.object);
    if (receiver !== null) return { receiver, method: memberName(callee), call: current };
    current = resolveValue(context, callee.object);
  }
  return null;
}

interface ImportTrackerOptions {
  typeImports?: boolean;
}

function createImportTracker(
  context: Rule.RuleContext,
  modules: ReadonlySet<string>,
  options: ImportTrackerOptions = {},
): ImportTracker {
  const named = new Map<string, ImportBinding>();
  const namespaces = new Map<string, AstIdentifier>();

  const isNamespace = (node: AstNode | null | undefined): boolean => {
    if (node?.type !== "Identifier") return false;
    const binding = namespaces.get(node.name);
    return binding !== undefined && isBindingReference(context, node, binding);
  };

  const importedName = (node: AstNode | null | undefined): string | null => {
    if (node?.type !== "Identifier") return null;
    const entry = named.get(node.name);
    return entry && isBindingReference(context, node, entry.binding) ? entry.imported : null;
  };

  const referenceName = (node: AstNode | null | undefined): string | null => {
    const value = unwrapExpression(node);
    if (value?.type === "Identifier") return importedName(value);
    if (value?.type !== "MemberExpression" && value?.type !== "OptionalMemberExpression") {
      return null;
    }
    return isNamespace(unwrapExpression(value.object)) ? memberName(value) : null;
  };

  return {
    track(node) {
      if (typeof node.source.value !== "string" || !modules.has(node.source.value)) return;
      for (const specifier of node.specifiers) {
        if (specifier.type === "ImportNamespaceSpecifier") {
          namespaces.set(specifier.local.name, specifier.local);
          continue;
        }
        if (
          specifier.type !== "ImportSpecifier" ||
          (!options.typeImports && "importKind" in specifier && specifier.importKind === "type")
        ) {
          continue;
        }
        const imported =
          specifier.imported.type === "Identifier"
            ? specifier.imported.name
            : String(specifier.imported.value);
        named.set(specifier.local.name, { binding: specifier.local, imported });
      }
    },

    callName: (call) => referenceName(call.callee),

    referenceName,

    importedAs: (node, name) => importedName(node) === name,

    importedName,

    isNamespace,
  };
}

export function configureImportTracker(context: Rule.RuleContext): ImportTracker {
  return createImportTracker(context, new Set([SDK_CONFIGURE_MODULE]));
}

export function configureTypeImportTracker(context: Rule.RuleContext): ImportTracker {
  return createImportTracker(context, new Set([SDK_CONFIGURE_MODULE]), { typeImports: true });
}

export function cliImportTracker(context: Rule.RuleContext): ImportTracker {
  return createImportTracker(context, new Set([SDK_CLI_MODULE]));
}

export function runtimeImportTracker(context: Rule.RuleContext): ImportTracker {
  return createImportTracker(context, new Set(SDK_RUNTIME_MODULES));
}

export function kyselyImportTracker(context: Rule.RuleContext): ImportTracker {
  return createImportTracker(context, new Set(KYSELY_MODULES));
}
