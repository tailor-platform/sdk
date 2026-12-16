import { describe, expect, test } from "vitest";
import { automationLevel, migrationDocMajor, renderMigrationDoc } from "./migration-doc";
import { allCodemods, NEXT_RELEASE } from "./registry";
import type { CodemodPackage } from "./types";

function makeCodemod(overrides: Partial<CodemodPackage>): CodemodPackage {
  return {
    id: "v2/example",
    name: "Example",
    description: "Example change.",
    since: "1.0.0",
    until: "2.0.0",
    scriptPath: "v2/example/scripts/transform.js",
    ...overrides,
  };
}

describe("migrationDocMajor", () => {
  test("files a codemod under the major of its until", () => {
    expect(migrationDocMajor(makeCodemod({ id: "v2/example", until: "3.0.0" }))).toBe(3);
  });

  test("files a NEXT_RELEASE codemod under the major in its id", () => {
    expect(migrationDocMajor(makeCodemod({ id: "v2/example", until: NEXT_RELEASE }))).toBe(2);
  });
});

describe("automationLevel", () => {
  test("transform with no residual signals is Automatic", () => {
    expect(automationLevel(makeCodemod({}))).toBe("Automatic");
  });

  test("transform with legacyPatterns/suspiciousPatterns/prompt is Partially automatic", () => {
    expect(automationLevel(makeCodemod({ legacyPatterns: ["x"] }))).toBe("Partially automatic");
    expect(automationLevel(makeCodemod({ suspiciousPatterns: ["x"], prompt: "do it" }))).toBe(
      "Partially automatic",
    );
  });

  test("no scriptPath is Manual", () => {
    expect(automationLevel(makeCodemod({ scriptPath: undefined }))).toBe("Manual");
  });

  test("a script that only reports is Manual", () => {
    expect(automationLevel(makeCodemod({ reviewOnly: true, prompt: "do it" }))).toBe("Manual");
    for (const id of ["v2/forward-relation-name", "v3/cli-static-website-show-progress"]) {
      expect(automationLevel(allCodemods.find((codemod) => codemod.id === id)!)).toBe("Manual");
    }
  });
});

describe("renderMigrationDoc", () => {
  test("renders heading, automation level, examples, and prompt", () => {
    const doc = renderMigrationDoc([
      makeCodemod({
        name: "executeScript arg",
        description: "Pass a value, not a string.",
        suspiciousPatterns: ["executeScript"],
        prompt: "Unwrap JSON.stringify in the arg.",
        examples: [{ before: "arg: JSON.stringify(x)", after: "arg: x" }],
      }),
    ]);

    expect(doc).toContain("# Migrating to v2");
    expect(doc).toMatch(
      /^---\ndescription: "Upgrade your project to Tailor Platform SDK v2 [^"\n]*"\n---\n\n# Migrating to v2\n/,
    );
    expect(doc).toContain("## executeScript arg");
    expect(doc).toContain("**Migration:** Partially automatic");
    expect(doc).toContain("Before:\n\n```ts\narg: JSON.stringify(x)\n```");
    expect(doc).toContain("After:\n\n```ts\narg: x\n```");
    expect(doc).toContain("<summary>Prompt for an AI agent");
    expect(doc).toContain("```text\nUnwrap JSON.stringify in the arg.\n```");
  });

  test("omits the prompt block for Automatic entries", () => {
    const doc = renderMigrationDoc([makeCodemod({ name: "Auto", description: "Auto change." })]);
    expect(doc).toContain("**Migration:** Automatic");
    expect(doc).not.toContain("<details>");
  });

  test("renders notices in a separate section without a migration label", () => {
    const doc = renderMigrationDoc([
      makeCodemod({ name: "Real migration", description: "Edit your code." }),
      makeCodemod({
        name: "Keyring storage",
        description: "Tokens move to the OS keyring.",
        scriptPath: undefined,
        notice: true,
      }),
    ]);

    expect(doc).toContain("## Behavioral changes (no migration required)");
    // The notice is a sub-section, not labelled as a migration.
    expect(doc).toContain("### Keyring storage");
    expect(doc.split("### Keyring storage")[1]).not.toContain("**Migration:**");
    // A real migration keeps its migration label and stays out of the notices section.
    expect(doc).toContain("## Real migration");
    expect(doc.indexOf("## Real migration")).toBeLessThan(doc.indexOf("## Behavioral changes"));
  });
});
