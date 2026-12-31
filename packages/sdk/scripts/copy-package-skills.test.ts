import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import { beforeEach, describe, expect, test } from "vitest";
import { copyPackageSkills } from "./copy-package-skills";

describe("copyPackageSkills", () => {
  let packageDir: string;
  const source = () => join(packageDir, "agent-skills", "tailor");
  const copied = () => join(packageDir, "skills", "tailor", "SKILL.md");

  beforeEach(() => {
    packageDir = tempDirForTest("sdk-skills-");
    mkdirSync(source(), { recursive: true });
    writeFileSync(join(source(), "SKILL.md"), "current\n");
  });

  test("puts the bundled skills under skills/, where pnpm looks for them", () => {
    copyPackageSkills(packageDir);

    expect(readFileSync(copied(), "utf8")).toBe("current\n");
  });

  test("drops a skill that the bundled skills no longer hold", () => {
    mkdirSync(join(packageDir, "skills", "retired"), { recursive: true });

    copyPackageSkills(packageDir);

    expect(existsSync(join(packageDir, "skills", "retired"))).toBe(false);
  });
});
