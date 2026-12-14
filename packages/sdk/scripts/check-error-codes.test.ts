import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { stubOsTempDir, tempDirForTest } from "@tailor-platform/shared/test-helpers/temp-dir";
import * as path from "pathe";
import { afterEach, describe, expect, test, vi } from "vitest";
import { cliErrorCodes, removedCliErrorCodes } from "../src/cli/errors/codes";
import { cliWarningTypes, removedCliWarningTypes } from "../src/cli/errors/warning-types";
import {
  checkReleasedCodes,
  latestReleaseTag,
  readReleasedCodes,
  REFERENCE_MARKER,
  referenceCodes,
} from "./check-error-codes";

const ref = (tag: string) => `0123456789abcdef\trefs/tags/${tag}`;

describe("latestReleaseTag", () => {
  test("picks the highest version, comparing numbers", () => {
    expect(
      latestReleaseTag([
        ref("@tailor-platform/sdk@2.9.0"),
        ref("@tailor-platform/sdk@2.54.0"),
        ref("@tailor-platform/sdk@2.10.1"),
        ref("@tailor-platform/create-sdk@9.0.0"),
      ]),
    ).toBe("@tailor-platform/sdk@2.54.0");
  });

  test("skips prereleases and peeled refs", () => {
    expect(
      latestReleaseTag([
        ref("@tailor-platform/sdk@2.54.0"),
        ref("@tailor-platform/sdk@2.55.0-next.0"),
        ref("@tailor-platform/sdk@2.56.0^{}"),
      ]),
    ).toBe("@tailor-platform/sdk@2.54.0");
  });
});

describe("referenceCodes", () => {
  test("reads the code of every bullet, beta and removed ones included", () => {
    const page = [
      "# CLI Error Codes",
      "",
      "- `A_CODE`: something failed.",
      "- `B_CODE` (Beta): something else failed, as `C_CODE` describes.",
      "",
      "## Removed Codes",
      "",
      "- `OLD_CODE`: the old failure. Replaced by `A_CODE`.",
    ].join("\n");

    expect(referenceCodes(page)).toEqual(["A_CODE", "B_CODE", "OLD_CODE"]);
  });

  test("reads the warning types too", () => {
    const page = [
      "- `A_CODE`: something failed.",
      "",
      "## Warning Types",
      "",
      "- `someWarning`: something went on anyway, as `otherWarning` describes.",
      "",
      "## Removed Warning Types",
      "",
      "- `oldWarning`: the old warning.",
    ].join("\n");

    expect(referenceCodes(page)).toEqual(["A_CODE", "someWarning", "oldWarning"]);
  });

  test("reads exactly the registered codes from the generated reference page", () => {
    const page = readFileSync(
      path.join(import.meta.dirname, "../docs/cli/error-codes.md"),
      "utf-8",
    );

    expect(page).toContain(REFERENCE_MARKER);
    expect(referenceCodes(page).toSorted()).toEqual(
      [
        ...Object.keys(cliErrorCodes),
        ...Object.keys(removedCliErrorCodes),
        ...Object.keys(cliWarningTypes),
        ...Object.keys(removedCliWarningTypes),
      ].toSorted(),
    );
  });
});

// Keep the developer's git config, such as commit signing, out of the fixture repositories.
const GIT_ENV = {
  PATH: process.env.PATH ?? "",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
    cwd,
    env: GIT_ENV,
    stdio: "ignore",
  });
}

const url = (dir: string) => pathToFileURL(dir).href;

function repository(): string {
  const dir = tempDirForTest("error-codes-repo-");
  git(dir, "init", "-q");
  return dir;
}

function release(dir: string, tag: string, files: Record<string, string>): void {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
    writeFileSync(path.join(dir, file), content);
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "--allow-empty", "-m", tag);
  git(dir, "tag", tag);
}

const page = (...codes: string[]) =>
  [REFERENCE_MARKER, "", ...codes.map((code) => `- \`${code}\`: what happened.`)].join("\n");

describe("readReleasedCodes", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  test("fetches the release into a temporary repository it removes, not the one it runs in", () => {
    const released = repository();
    release(released, "@tailor-platform/sdk@1.0.0", {
      "packages/sdk/docs/cli/error-codes.md": page("A_CODE"),
    });
    const caller = repository();
    release(caller, "first", {});
    release(caller, "second", {});
    vi.stubEnv("GIT_DIR", path.join(caller, ".git"));
    const temp = tempDirForTest("error-codes-tmp-");
    stubOsTempDir(temp);

    expect(readReleasedCodes(url(released)).codes).toEqual(["A_CODE"]);
    expect(readdirSync(temp)).toEqual([]);
    expect(
      execFileSync("git", ["rev-parse", "--is-shallow-repository"], {
        cwd: caller,
        encoding: "utf-8",
        env: GIT_ENV,
      }).trim(),
    ).toBe("false");
  });

  test("rejects a released reference page that lists no codes", () => {
    const released = repository();
    release(released, "@tailor-platform/sdk@1.0.0", {
      "packages/sdk/docs/cli/error-codes.md": `${REFERENCE_MARKER}\n\n* \`A_CODE\`: another bullet format.\n`,
    });

    expect(() => readReleasedCodes(url(released))).toThrow(/lists no codes/);
  });

  test("reads the reference page of the latest release, wherever it is under docs", () => {
    const released = repository();
    release(released, "@tailor-platform/sdk@1.9.0", {
      "packages/sdk/docs/cli/error-codes.md": page("A_CODE"),
    });
    release(released, "@tailor-platform/sdk@1.10.0", {
      "packages/sdk/docs/cli/error-codes.md": "moved\n",
      "packages/sdk/docs/errors.md": page("A_CODE", "B_CODE"),
    });

    expect(readReleasedCodes(url(released))).toEqual({
      tag: "@tailor-platform/sdk@1.10.0",
      codes: ["A_CODE", "B_CODE"],
    });
  });

  test("rejects a release that has the registry but no reference page", () => {
    const released = repository();
    release(released, "@tailor-platform/sdk@1.0.0", {
      "packages/sdk/src/cli/errors/codes.ts": "export const cliErrorCodes = {};\n",
    });

    expect(() => readReleasedCodes(url(released))).toThrow(/no reference page/);
  });

  test("fails when searching the release fails, instead of taking it for one without a reference", () => {
    const released = repository();
    release(released, "@tailor-platform/sdk@1.0.0", {
      "packages/sdk/docs/cli/error-codes.md": page("A_CODE"),
    });
    const bin = tempDirForTest("fake-git-");
    const realGit = execFileSync("which", ["git"], { encoding: "utf-8" }).trim();
    writeFileSync(
      path.join(bin, "git"),
      `#!/bin/sh\nif [ "$2" = grep ]; then echo "fatal: grep failed" >&2; exit 128; fi\nexec "${realGit}" "$@"\n`,
    );
    chmodSync(path.join(bin, "git"), 0o755);
    vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);

    expect(() => readReleasedCodes(url(released))).toThrow(/grep/);
  });

  test("rejects a repository without a release tag", () => {
    const released = repository();
    git(released, "commit", "-q", "--allow-empty", "-m", "start");

    expect(() => readReleasedCodes(url(released))).toThrow(/No @tailor-platform\/sdk@/);
  });
});

describe("checkReleasedCodes", () => {
  test("fails naming each released code the current reference no longer lists", () => {
    const released = repository();
    release(released, "@tailor-platform/sdk@1.0.0", {
      "packages/sdk/docs/cli/error-codes.md": page("A_CODE", "B_CODE", "OLD_CODE"),
    });

    const result = checkReleasedCodes(url(released), page("A_CODE", "OLD_CODE", "NEW_CODE"));

    expect(result.passed).toBe(false);
    expect(result.report).toContain("@tailor-platform/sdk@1.0.0 reported these CLI error codes");
    expect(result.report).toContain("  B_CODE\n");
    expect(result.report).toContain(
      "Record each in removedCliErrorCodes (src/cli/errors/codes.ts), or a warning type in removedCliWarningTypes (src/cli/errors/warning-types.ts)",
    );
    expect(result.report).toContain("merge main or push again");
    expect(result.report).not.toContain("A_CODE");
  });

  test("passes when every released code is still listed, as reported or removed", () => {
    const released = repository();
    release(released, "@tailor-platform/sdk@1.0.0", {
      "packages/sdk/docs/cli/error-codes.md": page("A_CODE", "OLD_CODE"),
    });

    expect(checkReleasedCodes(url(released), page("A_CODE", "OLD_CODE", "NEW_CODE"))).toEqual({
      passed: true,
      report: "Every CLI error code of @tailor-platform/sdk@1.0.0 is still listed.",
    });
  });

  test("passes a release from before the reference page", () => {
    const released = repository();
    release(released, "@tailor-platform/sdk@1.0.0", { "packages/sdk/docs/index.md": "# SDK\n" });

    expect(checkReleasedCodes(url(released), page("A_CODE"))).toEqual({
      passed: true,
      report: "@tailor-platform/sdk@1.0.0 has no error code reference yet; nothing to compare.",
    });
  });
});
