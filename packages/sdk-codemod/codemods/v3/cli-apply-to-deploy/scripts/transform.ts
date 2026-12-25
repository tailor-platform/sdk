import {
  excerptOf,
  findImportStatements,
  importSource,
  lineOf,
  localDeclarationNames,
  parseRoot,
  stringValue,
} from "../../../../src/ast-grep-helpers";
import { takesOnlyOtherExports } from "../../../../src/cli-export-reach";
import {
  hasOtherBindingNamed,
  renameBindingAndUsages,
} from "../../../../src/plugin-export-bindings";
import type { LlmReviewFinding } from "../../../../src/types";
import type { Edit, SgNode } from "@ast-grep/napi";

const CLI_MODULE = "@tailor-platform/sdk/cli";
const RENAMES: ReadonlyMap<string, string> = new Map([
  ["apply", "deploy"],
  ["ApplyOptions", "DeployOptions"],
]);
const BLOCK_KINDS: ReadonlySet<string> = new Set(["program", "statement_block"]);

function exportSource(exportStmt: SgNode): string | null {
  return stringValue(exportStmt.field("source"));
}

function cliReExports(root: SgNode): SgNode[] {
  return root
    .findAll({ rule: { kind: "export_statement" } })
    .filter((stmt) => exportSource(stmt) === CLI_MODULE);
}

/** Point the specifier at the new export while keeping the name it binds or re-exports. */
function specifierEdits(imported: SgNode, alias: SgNode | undefined): Edit[] {
  const renamed = RENAMES.get(imported.text());
  if (!renamed) return [];
  return [imported.replace(alias ? renamed : `${renamed} as ${imported.text()}`)];
}

function cliImportSpecifiers(imports: SgNode[]): SgNode[] {
  return imports
    .filter((stmt) => importSource(stmt) === CLI_MODULE)
    .flatMap((stmt) => stmt.findAll({ rule: { kind: "import_specifier" } }));
}

function specifierListEdits(root: SgNode, imports: SgNode[]): Edit[] {
  const aliasedImports = cliImportSpecifiers(imports).filter((spec) => spec.field("alias"));
  const exportSpecs = cliReExports(root).flatMap((stmt) =>
    stmt.findAll({ rule: { kind: "export_specifier" } }),
  );
  return [...aliasedImports, ...exportSpecs].flatMap((spec) => {
    const name = spec.field("name");
    return name ? specifierEdits(name, spec.field("alias") ?? undefined) : [];
  });
}

type BareImport = { name: SgNode; oldName: string; newName: string; renamable: boolean };

function typeParameterNames(root: SgNode): Set<string> {
  return new Set(
    root
      .findAll({ rule: { any: [{ kind: "type_parameter" }, { kind: "infer_type" }] } })
      .flatMap((param) => param.find({ rule: { kind: "type_identifier" } })?.text() ?? []),
  );
}

function bareImports(root: SgNode, imports: SgNode[]): BareImport[] {
  const declared = localDeclarationNames(root);
  const typeParameters = typeParameterNames(root);
  return cliImportSpecifiers(imports).flatMap((spec) => {
    const name = spec.field("name");
    if (!name || spec.field("alias")) return [];
    const oldName = name.text();
    const newName = RENAMES.get(oldName);
    if (!newName) return [];
    const renamable =
      !declared.has(newName) &&
      !typeParameters.has(newName) &&
      !hasOtherBindingNamed(root, oldName, name.range().start.index) &&
      !hasOtherBindingNamed(root, newName, -1);
    return [{ name, oldName, newName, renamable }];
  });
}

function bareImportEdits(root: SgNode, imports: SgNode[]): Edit[] {
  const edits: Edit[] = [];
  for (const { name, oldName, newName, renamable } of bareImports(root, imports)) {
    if (renamable) {
      renameBindingAndUsages({
        root,
        declNode: name,
        oldName,
        newName,
        edits,
        preserveExportNames: true,
      });
    }
  }
  return edits;
}

type NamespaceImport = { name: string; statement: SgNode; shadowed: boolean };

function namespaceImports(root: SgNode, imports: SgNode[]): NamespaceImport[] {
  const declared = localDeclarationNames(root);
  return imports
    .filter((stmt) => importSource(stmt) === CLI_MODULE)
    .flatMap((statement) =>
      statement
        .findAll({ rule: { kind: "namespace_import" } })
        .flatMap((ns) => ns.find({ rule: { kind: "identifier" } })?.text() ?? [])
        .map((name) => ({ name, statement, shadowed: declared.has(name) })),
    );
}

function rewritableNamespaces(namespaces: NamespaceImport[]): Set<string> {
  return new Set(namespaces.filter((ns) => !ns.shadowed).map((ns) => ns.name));
}

function qualifiedNames(root: SgNode): { qualifier?: SgNode | null; name?: SgNode | null }[] {
  return [
    ...root.findAll({ rule: { kind: "member_expression" } }).map((member) => ({
      qualifier: member.field("object"),
      name: member.field("property"),
    })),
    ...root.findAll({ rule: { kind: "nested_type_identifier" } }).map((nested) => ({
      qualifier: nested.children()[0],
      name: nested.children().at(-1),
    })),
  ];
}

function namespaceMemberEdits(root: SgNode, namespaces: Set<string>): Edit[] {
  return qualifiedNames(root).flatMap(({ qualifier, name }) => {
    if (!qualifier || !name || !namespaces.has(qualifier.text())) return [];
    const renamed = RENAMES.get(name.text());
    return renamed ? [name.replace(renamed)] : [];
  });
}

function enclosingStatement(node: SgNode): SgNode {
  let current = node;
  let parent = current.parent();
  while (parent && !BLOCK_KINDS.has(String(parent.kind()))) {
    current = parent;
    parent = current.parent();
  }
  return current;
}

function moduleName(node: SgNode | undefined): string | null {
  if (node?.kind() === "string") return stringValue(node);
  if (node?.kind() === "template_string") return node.text().slice(1, -1);
  return null;
}

function firstArgumentIsCliModule(call: SgNode): boolean {
  const first = call
    .field("arguments")
    ?.children()
    .find((child) => child.isNamed() && child.kind() !== "comment");
  return moduleName(first) === CLI_MODULE;
}

const NAME_KINDS = [
  "property_identifier",
  "type_identifier",
  "shorthand_property_identifier",
  "shorthand_property_identifier_pattern",
  "string_fragment",
];

function namesLegacyExport(root: SgNode): boolean {
  return (
    root.find({
      rule: {
        any: NAME_KINDS.map((kind) => ({ kind, regex: "^(?:apply|ApplyOptions)$" })),
      },
    }) !== null
  );
}

function finding(statement: SgNode, relativePath: string, message: string): LlmReviewFinding {
  return { file: relativePath, line: lineOf(statement), message, excerpt: excerptOf(statement) };
}

function reviewNodes(root: SgNode, relativePath: string): LlmReviewFinding[] {
  const findings = new Map<number, LlmReviewFinding>();
  const report = (node: SgNode, message: string) => {
    const statement = enclosingStatement(node);
    const start = statement.range().start.index;
    if (!findings.has(start)) findings.set(start, finding(statement, relativePath, message));
  };

  const namesLegacy = namesLegacyExport(root);
  for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
    if (!namesLegacy || !firstArgumentIsCliModule(call)) continue;
    if (takesOnlyOtherExports(call, new Set(RENAMES.keys()))) continue;
    report(
      call,
      call.children()[0]?.kind() === "import"
        ? `This file names apply or ApplyOptions, which v3 removes from ${CLI_MODULE}; where it reads them through this import(), read deploy or DeployOptions instead.`
        : `This file names apply or ApplyOptions, which v3 removes from ${CLI_MODULE}; where this call mocks or reads them, define or read deploy and DeployOptions instead.`,
    );
  }

  for (const stmt of cliReExports(root)) {
    if (stmt.children().some((child) => child.kind() === "export_clause")) continue;
    report(
      stmt,
      `This re-exports apply and ApplyOptions from ${CLI_MODULE}, which v3 removes; change the modules that import them through this file to deploy and DeployOptions.`,
    );
  }

  if (namesLegacy) {
    const namespaces = namespaceImports(root, findImportStatements(root));
    for (const { name, statement } of namespaces.filter((ns) => ns.shadowed)) {
      report(
        statement,
        `A local binding shadows the namespace ${name} imported from ${CLI_MODULE}, so ${name}.apply and ${name}.ApplyOptions were left as they are; rewrite them to deploy and DeployOptions where ${name} is this import.`,
      );
    }
    const qualifiers = new Set(qualifiedNames(root).map(({ qualifier }) => qualifier?.id()));
    for (const name of rewritableNamespaces(namespaces)) {
      const uses = root
        .findAll({ rule: { kind: "identifier", regex: `^${name}$` } })
        .filter(
          (use) => !use.inside({ rule: { kind: "import_statement" } }) && !qualifiers.has(use.id()),
        );
      for (const use of uses) {
        report(
          use,
          `This uses the namespace ${name} of ${CLI_MODULE} other than as ${name}.member; where it reaches apply or ApplyOptions, which v3 removes, use deploy or DeployOptions instead.`,
        );
      }
    }
  }

  const leftImports = new Map<number, { statement: SgNode; messages: string[] }>();
  for (const { name, oldName, newName } of bareImports(root, findImportStatements(root))) {
    const statement = enclosingStatement(name);
    const start = statement.range().start.index;
    const left = leftImports.get(start) ?? { statement, messages: [] };
    left.messages.push(
      `This file binds ${newName} or another ${oldName}, so this import of ${oldName} from ${CLI_MODULE} was left as it is: import ${newName} in its place, under another name where this file already binds ${newName}, and rename the uses of ${oldName} that read it.`,
    );
    leftImports.set(start, left);
  }
  for (const { statement, messages } of leftImports.values()) report(statement, messages.join(" "));

  return [...findings.values()];
}

function parse(source: string, filePath: string): SgNode | null {
  return source.includes(CLI_MODULE) ? parseRoot(source, filePath) : null;
}

/**
 * Import `deploy` / `DeployOptions` from `@tailor-platform/sdk/cli` in place of the deprecated
 * `apply` / `ApplyOptions` aliases and rename their uses, unless the file binds the new name or
 * another binding of the old one; re-export `deploy` / `DeployOptions` under the names the module
 * re-exported; and rewrite `apply` / `ApplyOptions` read through a namespace import of the module.
 * @param source - File contents
 * @param filePath - Path to the file being transformed
 * @returns Transformed source, or null when nothing matched
 */
export default function transform(source: string, filePath = ""): string | null {
  const root = parse(source, filePath);
  if (!root) return null;
  const imports = findImportStatements(root);
  const edits = [
    ...specifierListEdits(root, imports),
    ...bareImportEdits(root, imports),
    ...namespaceMemberEdits(root, rewritableNamespaces(namespaceImports(root, imports))),
  ];
  return edits.length === 0 ? null : root.commitEdits(edits);
}

/**
 * Report reads of `apply` / `ApplyOptions` that the transform leaves alone: a dynamic or type
 * `import()` of the module in a file that names them, an `export *` of it, a test mock of it that
 * defines `apply`, a namespace import that a local binding shadows or that is used other than
 * as a member access, and an import of either in a file that binds the new name or another
 * binding of the old one.
 * @param source - File contents
 * @param filePath - Path to the file being reviewed
 * @param relativePath - Repository-relative path reported to the user
 * @returns Findings for reads needing a manual change
 */
export function reviewFindings(
  source: string,
  filePath: string,
  relativePath: string,
): LlmReviewFinding[] {
  const root = parse(source, filePath);
  return root ? reviewNodes(root, relativePath) : [];
}

function readsApply(root: SgNode): boolean {
  return (
    root.find({
      rule: {
        any: ["identifier", "property_identifier"].map((kind) => ({ kind, regex: "^apply$" })),
      },
    }) !== null
  );
}

/**
 * Report each call other than `import()` that names the module, such as a test mock whose factory
 * is defined outside it, in a file that reads `apply`, that the transform rewrites, and that names
 * neither `apply` nor `ApplyOptions` afterward.
 * @param source - File contents before the transform
 * @param filePath - Path to the file being reviewed
 * @param relativePath - Repository-relative path reported to the user
 * @returns Findings for calls needing a manual change
 */
export function reviewFindingsBeforeTransform(
  source: string,
  filePath: string,
  relativePath: string,
): LlmReviewFinding[] {
  const rewritten = transform(source, filePath);
  const rewrittenRoot = rewritten === null ? null : parse(rewritten, filePath);
  const root = parse(source, filePath);
  if (!rewrittenRoot || !root || namesLegacyExport(rewrittenRoot) || !readsApply(root)) return [];
  const findings = new Map<number, LlmReviewFinding>();
  for (const call of root.findAll({ rule: { kind: "call_expression" } })) {
    if (call.children()[0]?.kind() === "import" || !firstArgumentIsCliModule(call)) continue;
    const statement = enclosingStatement(call);
    findings.set(
      statement.range().start.index,
      finding(
        statement,
        relativePath,
        `This file read apply from ${CLI_MODULE}, which v3 removes, and now reads deploy; where this call's mock factory, defined outside the call, or a manual mock of the module defines apply, define deploy there instead.`,
      ),
    );
  }
  return [...findings.values()];
}
