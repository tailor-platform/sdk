import * as path from "pathe";
import { parseRoot } from "../../../../src/ast-grep-helpers";
import { SOURCE_EXTENSIONS } from "../../../../src/walk-files";
import type { LlmReviewFinding, ProjectChanges, ProjectFiles } from "../../../../src/types";

const SEED_SUBPATH = "@tailor-platform/sdk/seed";
const REPLACED_BY_COMMANDS = /\b(?:validateSeedData|fillSeedData|hookSeedRows)\b/u;
const NO_REPLACEMENT_IMPORT =
  ", except for `validateSeedData`, `fillSeedData`, and `hookSeedRows`, which have no replacement import: run `tailor seed validate`, `tailor seed fill`, or `tailor seed apply`. Delete the file if it is the `exec.mjs` that seedPlugin generated before v2.";

function subpathFinding(source: string, file: string): LlmReviewFinding | null {
  if (!source.includes(SEED_SUBPATH)) return null;
  const literal = parseRoot(source, file)
    ?.findAll({ rule: { any: [{ kind: "string" }, { kind: "template_string" }] } })
    .find((node) => node.text().includes(SEED_SUBPATH));
  if (!literal) return null;
  const at = literal.range().start.index + literal.text().indexOf(SEED_SUBPATH);
  const line = source.slice(0, at).split("\n").length;
  return {
    file,
    line,
    message: `This names the removed \`${SEED_SUBPATH}\`. Import from \`@tailor-platform/sdk-plugin-seed/schema\` instead${REPLACED_BY_COMMANDS.test(source) ? NO_REPLACEMENT_IMPORT : "."}`,
    excerpt: source.split("\n")[line - 1]!.trim(),
  };
}

function generatedFinding(dir: string, findings: LlmReviewFinding[]): LlmReviewFinding {
  const what =
    findings.length === 1
      ? `1 generated \`*.schema.ts\` file in ${dir} imports`
      : `${findings.length} generated \`*.schema.ts\` files in ${dir} import`;
  return {
    ...findings[0]!,
    message: `${what} the removed \`${SEED_SUBPATH}\`. Do not edit generated files: run \`tailor generate\` with a \`@tailor-platform/sdk-plugin-seed\` that has the \`./schema\` entry.`,
  };
}

export function transformProject(project: ProjectFiles): ProjectChanges {
  const findings = project.paths
    .filter((file) => SOURCE_EXTENSIONS.has(path.extname(file)))
    .flatMap((file) => subpathFinding(project.read(file) ?? "", file) ?? []);
  const isGenerated = ({ file }: LlmReviewFinding) => file.endsWith(".schema.ts");
  const byDirectory = Map.groupBy(findings.filter(isGenerated), ({ file }) => path.dirname(file));
  return {
    findings: [
      ...[...byDirectory].map(([dir, files]) => generatedFinding(dir, files)),
      ...findings.filter((finding) => !isGenerated(finding)),
    ],
  };
}
