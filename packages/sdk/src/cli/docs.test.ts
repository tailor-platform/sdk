import { globSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { assertDocMatch, UPDATE_GOLDEN_ENV } from "@politty/zod/docs";
import { format } from "oxfmt";
import { join, normalize } from "pathe";
import { describe, expect, test, vi } from "vitest";
import { z } from "zod";
import { REFERENCE_MARKER } from "../../scripts/check-error-codes";
import { commonArgs } from "./args/args";
import {
  cliErrorCodes,
  type CLIErrorCodeEntry,
  removedCliErrorCodes,
  type RemovedCLIErrorCodeEntry,
} from "./errors/codes";
import { mainCommand } from "./main";
import { extractFrontmatter } from "./test-helpers/frontmatter";

async function mdFormatter(content: string): Promise<string> {
  const result = await format("file.md", content);
  return result.code;
}

vi.mock("@politty/zod", async () => {
  const actual = await vi.importActual("@politty/zod");
  return { ...actual, runMain: vi.fn() };
});

const templateFiles: [output: string, commands: string[]][] = [
  ["application", ["init", "generate", "deploy", "remove", "show", "open", "api"]],
  ["tailordb", ["tailordb"]],
  ["data", ["data"]],
  ["query", ["query"]],
  ["user", ["login", "logout", "auth", "user"]],
  ["organization", ["organization"]],
  ["workspace", ["workspace", "profile"]],
  ["auth", ["authconnection", "machineuser", "oauth2client", "idpclient"]],
  ["workflow", ["workflow"]],
  ["function", ["function"]],
  ["executor", ["executor"]],
  ["secret", ["secret"]],
  ["staticwebsite", ["staticwebsite"]],
  ["crashreport", ["crashreport"]],
  ["notification", ["notification"]],
  ["upgrade", ["upgrade"]],
  ["skills", ["skills"]],
  ["plugin", ["plugin"]],
  ["completion", ["completion"]],
];

const targetCommands = templateFiles.flatMap(([, commands]) => commands);

const templates = {
  ...Object.fromEntries(
    templateFiles.map(([name]) => [`docs/cli/${name}.md`, `docs/cli/${name}.template.md`]),
  ),
  "docs/cli-reference.md": "docs/cli-reference.template.md",
};

describe("CLI Documentation", () => {
  test("output files contain no politty markers", () => {
    for (const outputPath of Object.keys(templates)) {
      const content = readFileSync(new URL(`../../${outputPath}`, import.meta.url), "utf-8");
      expect(content, `${outputPath} should not contain politty markers`).not.toContain(
        "<!-- politty:",
      );
    }
  });

  test("matches golden files", { timeout: 60000 }, async () => {
    await assertDocMatch({
      command: mainCommand,
      templates,
      targetCommands,
      // strip unknown keys
      globalArgs: z.object(commonArgs),
      formatter: mdFormatter,
    });
  });
});

describe("CLI error code reference", () => {
  const pagePath = fileURLToPath(new URL("../../docs/cli/error-codes.md", import.meta.url));

  function renderErrorCodeReference(): string {
    const codes = Object.entries<CLIErrorCodeEntry>(cliErrorCodes).map(
      ([code, entry]) => `- \`${code}\`${entry.beta ? " (Beta)" : ""}: ${entry.description}`,
    );
    const removed = Object.entries<RemovedCLIErrorCodeEntry>(removedCliErrorCodes).map(
      ([code, entry]) =>
        `- \`${code}\`: ${entry.description}${entry.replacedBy ? ` Replaced by \`${entry.replacedBy}\`.` : ""}`,
    );
    return [
      "---",
      'description: "Look up what each error code that the tailor CLI reports in `error.code` means."',
      "---",
      "",
      "# CLI Error Codes",
      "",
      REFERENCE_MARKER,
      "",
      "A `tailor` command that fails while JSON output is on writes a JSON error envelope to stderr, and its `error.code` names what failed. [JSON Output](../cli-reference.md#json-output) describes the envelope's other fields. Each entry below says what happened; the next step, where one exists, is in `error.suggestion` and `error.next`.",
      "",
      "A code that a release reported stays listed: when a later release stops reporting it, it moves to Removed Codes with the code that replaces it, if any. `(Beta)` marks a code that only beta commands, options, or behavior report. `tailor tailordb migration test` deploys the pending migrations to a test workspace, so it can also report the codes of `tailor deploy`. The migration codes use the terms of [TailorDB Migrations](../services/tailordb/migration.md) and [Operating TailorDB Migrations](../services/tailordb/migration-operations.md). Other plugins can report codes of their own (see [Custom Plugins](../plugin/custom.md)), which this page does not list.",
      "",
      "## Codes",
      "",
      ...codes,
      ...(removed.length > 0 ? ["", "## Removed Codes", "", ...removed] : []),
      "",
    ].join("\n");
  }

  // Before "tailor skill", which reads this page's description.
  test("lists every registered code with its description", async () => {
    const expected = await mdFormatter(renderErrorCodeReference());
    if (process.env[UPDATE_GOLDEN_ENV] === "true") {
      writeFileSync(pagePath, expected);
    }

    expect(readFileSync(pagePath, "utf-8"), "Run `pnpm docs:update` in packages/sdk.").toBe(
      expected,
    );
  });
});

describe("tailor skill", () => {
  const docsDir = fileURLToPath(new URL("../../docs", import.meta.url));
  const skillPath = fileURLToPath(new URL("../../agent-skills/tailor/SKILL.md", import.meta.url));
  const startMarker = "<!-- docs-pages:start (generated by `pnpm docs:update`) -->";
  const endMarker = "<!-- docs-pages:end -->";

  function renderDocsPages(): string {
    const pages = globSync("**/*.md", { cwd: docsDir })
      .map((page) => normalize(page))
      .filter((page) => !page.endsWith(".template.md"))
      .toSorted();
    return pages
      .map((page) => {
        const description = extractFrontmatter(
          readFileSync(join(docsDir, page), "utf-8"),
        )?.description;
        expect(description, `${page} needs a frontmatter description`).toEqual(expect.any(String));
        return `- \`${page}\`: ${String(description)}`;
      })
      .join("\n");
  }

  // Runs after "matches golden files", whose update rewrites the CLI pages this list reads.
  test("lists every docs page with its description", async () => {
    const skill = readFileSync(skillPath, "utf-8");
    const start = skill.indexOf(startMarker);
    const end = skill.indexOf(endMarker);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);

    const expected = await mdFormatter(
      `${skill.slice(0, start + startMarker.length)}\n\n${renderDocsPages()}\n\n${skill.slice(end)}`,
    );
    if (process.env[UPDATE_GOLDEN_ENV] === "true") {
      writeFileSync(skillPath, expected);
    }

    expect(
      readFileSync(skillPath, "utf-8"),
      "Run `pnpm docs:update` in packages/sdk, then `bash .github/scripts/sync-skills.sh` at the repository root.",
    ).toBe(expected);
  });
});
