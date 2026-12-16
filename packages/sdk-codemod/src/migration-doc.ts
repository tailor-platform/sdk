import { NEXT_RELEASE } from "./registry";
import type { CodemodPackage } from "./types";

export type AutomationLevel = "Automatic" | "Partially automatic" | "Manual";

/**
 * Classify how much of a migration the codemod automates.
 * - `Automatic`: a transform fully covers it, with no residual to flag.
 * - `Partially automatic`: a transform covers the common cases but flags
 *   residuals (via `legacyPatterns`/`sourceStringLegacyPatterns`/
 *   `sourceTextLegacyPatterns`/`suspiciousPatterns`/
 *   `sourceStringSuspiciousPatterns`/`jsonStringSuspiciousPatterns`/`prompt`) to
 *   finish.
 * - `Manual`: no transform, or one that only reports (`reviewOnly`); the change
 *   is migrated by hand (optionally guided by a `prompt`). Whether a person or
 *   an LLM does it does not matter here.
 * @param codemod - The codemod registry entry
 * @returns The automation level
 */
export function automationLevel(codemod: CodemodPackage): AutomationLevel {
  if (!codemod.scriptPath || codemod.reviewOnly) return "Manual";
  const flagsResidual =
    (codemod.legacyPatterns?.length ?? 0) > 0 ||
    (codemod.sourceStringLegacyPatterns?.length ?? 0) > 0 ||
    (codemod.sourceTextLegacyPatterns?.length ?? 0) > 0 ||
    (codemod.suspiciousPatterns?.length ?? 0) > 0 ||
    (codemod.sourceStringSuspiciousPatterns?.length ?? 0) > 0 ||
    (codemod.jsonStringSuspiciousPatterns?.length ?? 0) > 0 ||
    codemod.prompt != null;
  return flagsResidual ? "Partially automatic" : "Automatic";
}

function renderEntry(codemod: CodemodPackage): string {
  const level = automationLevel(codemod);
  const lines: string[] = [`## ${codemod.name}`, "", `**Migration:** ${level}`, ""];
  lines.push(codemod.description, "");

  for (const example of codemod.examples ?? []) {
    const fence = "```" + (example.lang ?? "ts");
    if (example.caption) lines.push(example.caption, "");
    lines.push(
      "Before:",
      "",
      fence,
      example.before,
      "```",
      "",
      "After:",
      "",
      fence,
      example.after,
      "```",
      "",
    );
  }

  if (level !== "Automatic" && codemod.prompt != null) {
    const summary =
      level === "Manual"
        ? "Prompt for an AI agent (to perform this migration)"
        : "Prompt for an AI agent (to finish the cases the codemod could not migrate)";
    lines.push(
      "<details>",
      `<summary>${summary}</summary>`,
      "",
      "```text",
      codemod.prompt.trimEnd(),
      "```",
      "",
      "</details>",
      "",
    );
  }

  return lines.join("\n");
}

/** Render an informational behavioral-change notice (no migration). */
function renderNotice(codemod: CodemodPackage): string {
  return [`### ${codemod.name}`, "", codemod.description, ""].join("\n");
}

/**
 * The major version whose migration doc lists a codemod.
 * @param codemod - The registered codemod
 * @returns The major of its `until`, or of its `v<major>/` id while `until` is unresolved
 */
export function migrationDocMajor(codemod: CodemodPackage): number {
  const version = codemod.until === NEXT_RELEASE ? codemod.id.slice(1) : codemod.until;
  return Number.parseInt(version, 10);
}

/**
 * Render one major version's migration guide from the codemod registry. The
 * registry is the single source of truth; missing detail is added to the
 * codemod definitions.
 * @param codemods - The codemods targeting this major, in registration order
 * @param major - The major version the guide migrates to (default: 2)
 * @returns The migration guide as Markdown
 */
export function renderMigrationDoc(codemods: CodemodPackage[], major = 2): string {
  const header = [
    "---",
    `description: "Upgrade your project to Tailor Platform SDK v${major} by running the codemods and finishing the changes they report as not migrated automatically."`,
    "---",
    "",
    `# Migrating to v${major}`,
    "",
    "<!-- Generated from the sdk-codemod registry. Run `pnpm codemod:docs:update` and edit `packages/sdk-codemod/src/registry.ts` instead of this file. -->",
    "",
    "Run the codemods, then finish anything reported as not migrated automatically:",
    "",
    "```sh",
    "npx @tailor-platform/sdk-codemod --from <current-version> --to <target-version>",
    "```",
    "",
  ].join("\n");

  const migrations = codemods.filter((c) => !c.notice);
  const notices = codemods.filter((c) => c.notice);

  const sections = [header, migrations.map(renderEntry).join("\n")];
  if (notices.length > 0) {
    sections.push(
      [
        "## Behavioral changes (no migration required)",
        "",
        `These v${major} changes alter runtime or CLI behavior; no source change is needed.`,
        "",
        notices.map(renderNotice).join("\n"),
      ].join("\n"),
    );
  }

  return `${sections.join("\n")}`.replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
