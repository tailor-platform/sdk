import * as fs from "node:fs";
import * as path from "pathe";
import picomatch from "picomatch";
import { describe, expect, test } from "vitest";
import { NEXT_RELEASE, V2_NEXT_PENDING, allCodemods, getApplicableCodemods } from "./registry";

describe("getApplicableCodemods", () => {
  test("returns codemods when upgrading across their version boundary", () => {
    const codemods = getApplicableCodemods("1.33.0", "2.0.0");
    expect(codemods.length).toBeGreaterThan(0);
    expect(codemods[0]!.id).toBe("v2/type-only-imports");
  });

  test("returns all v2 codemods when upgrading to the stable boundary", () => {
    expect(getApplicableCodemods("1.67.1", "2.0.0").map((codemod) => codemod.id)).toEqual(
      allCodemods.filter((codemod) => codemod.until === "2.0.0").map((codemod) => codemod.id),
    );
  });

  test("returns the function run rename only when crossing the v3 boundary", () => {
    expect(getApplicableCodemods("1.67.1", "2.0.0").map((codemod) => codemod.id)).not.toContain(
      "v3/function-test-run-rename",
    );
    expect(getApplicableCodemods("2.3.0", "2.9.0").map((codemod) => codemod.id)).not.toContain(
      "v3/function-test-run-rename",
    );
    expect(getApplicableCodemods("2.3.0", "3.0.0").map((codemod) => codemod.id)).toContain(
      "v3/function-test-run-rename",
    );
    expect(getApplicableCodemods("1.22.0", "3.0.0").map((codemod) => codemod.id)).toContain(
      "v3/function-test-run-rename",
    );
    expect(getApplicableCodemods("1.21.0", "3.0.0").map((codemod) => codemod.id)).not.toContain(
      "v3/function-test-run-rename",
    );
  });

  test("bundles every registered transform script", () => {
    const tsdownConfig = fs.readFileSync(path.resolve(__dirname, "../tsdown.config.ts"), "utf-8");
    const missing = allCodemods
      .flatMap((codemod) => (codemod.scriptPath ? [codemod.scriptPath] : []))
      .map((scriptPath) => `codemods/${scriptPath.replace(/\.js$/, ".ts")}`)
      .filter((scriptPath) => !tsdownConfig.includes(scriptPath));

    expect(missing).toEqual([]);
  });

  test("returns codemods when upgrading to a prerelease at their version boundary", () => {
    const prereleaseCodemods = getApplicableCodemods("1.67.1", "2.0.0-next.2");
    const prereleaseIds = prereleaseCodemods.map((codemod) => codemod.id);

    expect(prereleaseIds).toEqual(
      allCodemods
        .filter(
          (codemod) =>
            codemod.prereleaseUntil === "2.0.0-next.1" ||
            codemod.prereleaseUntil === "2.0.0-next.2",
        )
        .map((codemod) => codemod.id),
    );
    expect(prereleaseIds).not.toContain("v2/auth-attributes-rename");
    expect(prereleaseIds).not.toContain("v2/db-type-to-table");
    expect(prereleaseIds).not.toContain("v2/env-var-rename");
    expect(prereleaseIds).not.toContain("v2/rename-bin");
    expect(prereleaseIds).not.toContain("v2/node-minimum-22-15-0");
  });

  test("returns db.type to db.table codemod for the prerelease that removes db.type", () => {
    const prereleaseIds = getApplicableCodemods("1.67.1", "2.0.0-next.4").map(
      (codemod) => codemod.id,
    );

    expect(prereleaseIds).toContain("v2/db-type-to-table");
  });

  test("reviews forward relation names at the prerelease that changes their defaults", () => {
    const previousIds = getApplicableCodemods("1.67.1", "2.0.0-next.4").map(
      (codemod) => codemod.id,
    );
    const codemod = getApplicableCodemods("2.0.0-next.4", "2.0.0-next.5").find(
      (entry) => entry.id === "v2/forward-relation-name",
    );

    expect(previousIds).not.toContain("v2/forward-relation-name");
    expect(codemod?.scriptPath).toBe("v2/forward-relation-name/scripts/transform.js");
    expect(codemod?.prompt).toContain("toward.as");
    expect(codemod?.prompt).toContain("GraphQL");
    expect(codemod?.prompt).toContain("non-empty");
    expect(codemod?.prompt).toContain("empty or dynamic");

    const aliasPattern = codemod?.suspiciousPatterns?.[0];
    expect(aliasPattern).toBeInstanceOf(RegExp);
    expect((aliasPattern as RegExp).test("const relation = db.uuid().relation;")).toBe(true);
    expect((aliasPattern as RegExp).test("db.uuid().relation({ type, toward });")).toBe(false);

    const aliasPatterns = codemod?.suspiciousPatterns as RegExp[];
    expect(aliasPatterns.some((pattern) => pattern.test("const { relation } = db.uuid();"))).toBe(
      true,
    );
    expect(
      aliasPatterns.some((pattern) => pattern.test('db.uuid()["relation"]({ type, toward })')),
    ).toBe(true);
  });

  test("warns about onNamespaceLoaded left as a member name, not about a local of that name", () => {
    const codemod = getApplicableCodemods("2.39.0", "3.0.0").find(
      (entry) => entry.id === "v3/tailordb-namespace-loaded-rename",
    );
    const patterns = (codemod?.legacyPatterns ?? []).filter(
      (pattern): pattern is RegExp => pattern instanceof RegExp,
    );
    const warns = (line: string) => patterns.some((pattern) => pattern.test(line));

    const unmigrated = [
      "  onNamespaceLoaded(context) {",
      "  async onNamespaceLoaded() {",
      "  onNamespaceLoaded?(context: Context): Output;",
      "  onNamespaceLoaded = () => ({});",
      'const plugin = { id: "a", onNamespaceLoaded: () => ({}) };',
      "const output = plugin.onNamespaceLoaded?.(context);",
      "export const plugin = { onNamespaceLoaded };",
      "const { onNamespaceLoaded } = plugin;",
    ];
    const migrated = [
      'const onNamespaceLoaded: Plugin["onTailorDBNamespaceLoaded"] = () => ({});',
      "export const plugin = { onTailorDBNamespaceLoaded: onNamespaceLoaded };",
      "const { onTailorDBNamespaceLoaded: onNamespaceLoaded } = plugin;",
    ];

    expect(unmigrated.filter((line) => !warns(line))).toEqual([]);
    expect(migrated.filter(warns)).toEqual([]);
  });

  test("flags the secrets accessors of an object with any name that says secret, and no other use of it", () => {
    const patterns = allCodemods.find((entry) => entry.id === "v3/secrets-get-to-secretmanager")
      ?.suspiciousPatterns as RegExp[];
    const flags = (source: string) => patterns.some((pattern) => pattern.test(source));
    const accessors = [
      'await secrets.get("v", "k");',
      'import { secrets as config } from "../tailor.config";',
      "const config = secrets;",
      "const config = secrets\n",
      "const config = mailSecrets;",
      'import { mailSecrets as config } from "../tailor.config";',
      "const read = secrets.get;",
      "const { get } = secrets;",
      'configSecrets.get("v", "k");',
      'await mailSecrets.getAll("v", ["k"]);',
      'await mailSecrets?.get("v", "k");',
      'await mailSecrets\n  .get("v", "k");',
      'await mailSecrets.\n  get("v", "k");',
      'SECRETS.get("v", "k");',
      "const { get: read } = mailSecrets;",
      "const {\n  getAll,\n} = mailSecrets;",
    ];
    const others = [
      'const token = secrets["a"];',
      "const token = secrets.token;",
      'await secretmanager.getSecret("v", "k");',
      'const secrets = await secretmanager.getSecrets("v", ["a"]);',
      'const reading = getSecrets("v", ["a"]);',
      "const names = secretsByVault;",
      "const token = secrets?.token;",
      "const { apiKey } = secrets;",
      "const { apiKey } = mailSecrets;",
      'import { mailSecrets } from "./secrets";',
      'params.get("secret");',
    ];

    expect(accessors.filter((source) => !flags(source))).toEqual([]);
    expect(others.filter(flags)).toEqual([]);
  });

  test("returns empty when both versions are before the codemod boundary", () => {
    expect(getApplicableCodemods("1.0.0", "1.5.0")).toEqual([]);
  });

  test("uses each codemod's prerelease boundary", () => {
    const ids = getApplicableCodemods("1.67.1", "2.0.0-next.1").map((codemod) => codemod.id);
    const authInvokerCallUnwrap = getApplicableCodemods("1.67.1", "2.0.0-next.1").find(
      (codemod) => codemod.id === "v2/auth-invoker-call-unwrap",
    );

    expect(ids).toContain("v2/test-run-arg-input");
    expect(ids).toContain("v2/auth-invoker-call-unwrap");
    expect(authInvokerCallUnwrap?.suspiciousPatterns).toEqual(["auth.invoker"]);
    expect(authInvokerCallUnwrap?.reviewSupersededBy).toEqual(["v2/auth-invoker-unwrap"]);
    expect(ids).not.toContain("v2/execute-script-arg");
    expect(ids).not.toContain("v2/principal-unify");
  });

  test("throws when since is not a semver version", () => {
    allCodemods.push({
      id: "v2/invalid-since",
      name: "Invalid since",
      description: "Invalid since",
      since: "1.x",
      until: "2.0.0",
    });

    try {
      expect(() => getApplicableCodemods("1.0.0", "2.0.0")).toThrow(
        "Codemod v2/invalid-since since must be a valid semver version: 1.x",
      );
    } finally {
      allCodemods.pop();
    }
  });

  test("throws when since is not older than the stable boundary", () => {
    allCodemods.push({
      id: "v2/empty-range",
      name: "Empty range",
      description: "Empty range",
      since: "2.0.0",
      until: "2.0.0",
    });

    try {
      expect(() => getApplicableCodemods("1.0.0", "2.0.0")).toThrow(
        "Codemod v2/empty-range since must be older than the boundary it applies up to: 2.0.0 >= 2.0.0",
      );
    } finally {
      allCodemods.pop();
    }
  });

  test("throws when since is not older than a concrete prereleaseUntil", () => {
    allCodemods.push({
      id: "v2/empty-prerelease-range",
      name: "Empty prerelease range",
      description: "Empty prerelease range",
      since: "2.0.0-next.5",
      until: "2.0.0",
      prereleaseUntil: "2.0.0-next.3",
    });

    try {
      expect(() => getApplicableCodemods("1.0.0", "2.0.0")).toThrow(
        "Codemod v2/empty-prerelease-range since must be older than the boundary it applies up to: 2.0.0-next.5 >= 2.0.0-next.3",
      );
    } finally {
      allCodemods.pop();
    }
  });

  test("throws when a prerelease boundary is not a prerelease version", () => {
    allCodemods.push({
      id: "v2/invalid-prerelease-boundary",
      name: "Invalid prerelease boundary",
      description: "Invalid prerelease boundary",
      since: "1.0.0",
      until: "2.0.0",
      prereleaseUntil: "2.0.0",
    });

    try {
      expect(() => getApplicableCodemods("1.0.0", "2.0.0-next.1")).toThrow(
        "Codemod v2/invalid-prerelease-boundary prereleaseUntil must be a prerelease version: 2.0.0",
      );
    } finally {
      allCodemods.pop();
    }
  });

  test("returns empty when the source prerelease already reached the codemod boundary", () => {
    expect(getApplicableCodemods("2.0.0-next.2", "2.0.0-next.2")).toEqual([]);
  });

  describe("a codemod pinned to V2_NEXT_PENDING", () => {
    const pending = {
      id: "v2/pending-boundary-test",
      name: "Pending boundary test",
      description: "Pending boundary test",
      since: "1.0.0",
      until: "2.0.0",
      prereleaseUntil: V2_NEXT_PENDING,
    };

    test("never applies while upgrading between prereleases", () => {
      allCodemods.push(pending);
      try {
        expect(getApplicableCodemods("2.0.0-next.4", "2.0.0-next.5")).not.toContain(pending);
      } finally {
        allCodemods.pop();
      }
    });

    test("still applies once the target reaches the stable boundary, as a fallback", () => {
      allCodemods.push(pending);
      try {
        expect(getApplicableCodemods("2.0.0-next.4", "2.0.0")).toContain(pending);
      } finally {
        allCodemods.pop();
      }
    });
  });

  describe("a codemod whose until is NEXT_RELEASE", () => {
    const unreleased = {
      id: "v2/next-release-boundary-test",
      name: "Next release boundary test",
      description: "Next release boundary test",
      since: "1.0.0",
      until: NEXT_RELEASE,
    };

    test.each([
      ["2.20.0", "2.21.0"],
      ["1.67.1", "3.0.0"],
      ["2.20.0", "2.21.0-next.1"],
    ])("is not offered before its release resolves the boundary (%s → %s)", (from, to) => {
      allCodemods.push(unreleased);
      try {
        expect(getApplicableCodemods(from, to)).not.toContain(unreleased);
      } finally {
        allCodemods.pop();
      }
    });

    test("rejects a prereleaseUntil, which cannot be checked against an unknown until", () => {
      allCodemods.push({ ...unreleased, prereleaseUntil: "2.21.0-next.1" });
      try {
        expect(() => getApplicableCodemods("2.20.0", "2.21.0")).toThrow(
          "Codemod v2/next-release-boundary-test cannot combine until: NEXT_RELEASE with prereleaseUntil",
        );
      } finally {
        allCodemods.pop();
      }
    });
  });

  test("runs stable-only codemods when upgrading from a prerelease to stable", () => {
    const ids = getApplicableCodemods("2.0.0-next.2", "2.0.0").map((codemod) => codemod.id);

    expect(ids).toContain("v2/auth-attributes-rename");
    expect(ids).toContain("v2/db-type-to-table");
    expect(ids).toContain("v2/env-var-rename");
    expect(ids).toContain("v2/rename-bin");
    expect(ids).toContain("v2/node-minimum-22-15-0");
    expect(ids).not.toContain("v2/principal-unify");
    expect(ids).not.toContain("v2/auth-invoker-unwrap");
  });

  test("returns empty when the target prerelease is before the codemod boundary", () => {
    expect(getApplicableCodemods("1.67.1", "1.99.0-next.1")).toEqual([]);
  });

  test("returns the function script rename only to callers who can have used function script", () => {
    const ids = (from: string, to: string) =>
      getApplicableCodemods(from, to).map((codemod) => codemod.id);

    expect(ids("2.5.0", "3.0.0")).toContain("v3/function-script-rename");
    expect(ids("2.4.0", "3.0.0")).not.toContain("v3/function-script-rename");
    expect(ids("2.30.0", "2.9.0")).not.toContain("v3/function-script-rename");
    expect(ids("2.30.0", "3.0.0")).toContain("v3/function-script-rename");
  });

  test("returns empty when both versions are after the codemod boundary", () => {
    expect(getApplicableCodemods("3.0.0", "4.0.0")).toEqual([]);
  });

  test("returns empty when from is already at the codemod boundary", () => {
    expect(getApplicableCodemods("2.0.0", "2.1.0")).toEqual([]);
  });

  test("throws for invalid semver versions", () => {
    expect(() => getApplicableCodemods("invalid", "2.0.0")).toThrow("Invalid fromVersion");
    expect(() => getApplicableCodemods("1.0.0", "invalid")).toThrow("Invalid toVersion");
  });

  test("apply-to-deploy scans source files with embedded CLI strings", () => {
    const applyToDeploy = getApplicableCodemods("1.67.1", "2.0.0").find(
      (codemod) => codemod.id === "v2/apply-to-deploy",
    );

    expect(applyToDeploy?.filePatterns).toEqual(
      expect.arrayContaining(["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"]),
    );
  });

  test("env-var-rename scans env files, CI configs, and source files", () => {
    const envVarRename = getApplicableCodemods("1.67.1", "2.0.0").find(
      (codemod) => codemod.id === "v2/env-var-rename",
    );

    expect(envVarRename?.filePatterns).toEqual(
      expect.arrayContaining([
        "**/.env",
        "**/.env.*",
        "**/*.{env,sh,bash,zsh,yml,yaml,json,md}",
        "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
      ]),
    );
    expect(envVarRename?.legacyPatterns).toContain("TAILOR_PLATFORM_SDK_CONFIG_PATH");
    expect(envVarRename?.legacyPatterns).toContain("TAILOR_TOKEN");
    expect(envVarRename?.sourceStringLegacyPatterns).toEqual(
      expect.arrayContaining(["PLATFORM_URL", "PLATFORM_OAUTH2_CLIENT_ID", "LOG_LEVEL"]),
    );
  });

  test("rename-bin scans source files and declaration comments", () => {
    const sourcePattern = "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}";
    const renameBin = getApplicableCodemods("1.67.1", "2.0.0").find(
      (codemod) => codemod.id === "v2/rename-bin",
    );

    expect(renameBin?.filePatterns).toEqual(expect.arrayContaining([sourcePattern]));
    expect(renameBin?.sourceStringLegacyPatterns).toHaveLength(3);
    expect(renameBin?.sourceTextLegacyPatterns).toHaveLength(3);
    const sourceStringPatterns = renameBin?.sourceStringLegacyPatterns as RegExp[];
    const matchesSourceStringPattern = (value: string) =>
      sourceStringPatterns.some((pattern) => pattern.test(value));
    expect(matchesSourceStringPattern("tailor-sdk deploy")).toBe(true);
    expect(matchesSourceStringPattern("tailor-sdk apply")).toBe(true);
    expect(matchesSourceStringPattern('sh -c "tailor-sdk apply"')).toBe(true);
    expect(matchesSourceStringPattern('bash -lc "tailor-sdk crash-report list"')).toBe(true);
    expect(matchesSourceStringPattern('Run "tailor-sdk crash-report list" manually')).toBe(true);
    expect(matchesSourceStringPattern("tailor-sdk.cmd crash-report list")).toBe(true);
    expect(matchesSourceStringPattern("tailor --profile tailor-sdk deploy")).toBe(false);
    expect(matchesSourceStringPattern("tailor --name   tailor-sdk deploy")).toBe(false);
    expect(matchesSourceStringPattern('tailor --arg "tailor-sdk deploy" deploy')).toBe(false);
    expect(matchesSourceStringPattern('tailor --arg "tailor-sdk apply" deploy')).toBe(false);
    expect(matchesSourceStringPattern("tailor --name 'tailor-sdk crash-report list' deploy")).toBe(
      false,
    );
    const matches = picomatch(renameBin?.filePatterns ?? [], { dot: true });
    expect(matches("packages/app/frontend/e2e/global-setup.ts")).toBe(true);
    expect(matches("tailor.d.ts")).toBe(true);
  });

  test("flags source files for runtime globals review", () => {
    const codemod = allCodemods.find((entry) => entry.id === "v2/runtime-globals-opt-in");

    expect(codemod?.scriptPath).toBe("v2/runtime-globals-opt-in/scripts/transform.js");
    expect(codemod?.filePatterns).toContain("**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}");
    expect(codemod?.suspiciousPatterns).toContain("tailor.idp");
    expect(codemod?.suspiciousPatterns).toContain("tailor.secretmanager");
    expect(codemod?.suspiciousPatterns).toContain("tailor.authconnection");
    expect(
      codemod?.sourceStringSuspiciousPatterns?.some(
        (pattern) =>
          pattern instanceof RegExp &&
          pattern.test("const client = new tailor.idp.Client;") &&
          pattern.test("const client = new\ntailor.idp.Client;"),
      ),
    ).toBe(true);
    expect(
      codemod?.sourceStringSuspiciousPatterns?.some(
        (pattern) => pattern instanceof RegExp && pattern.test("const C = tailor.idp.Client;"),
      ),
    ).toBe(true);
    expect(
      codemod?.sourceStringSuspiciousPatterns?.some(
        (pattern) =>
          pattern instanceof RegExp && pattern.test("await tailor.secretmanager.getSecret();"),
      ),
    ).toBe(true);
    expect(
      codemod?.sourceStringSuspiciousPatterns?.some(
        (pattern) =>
          pattern instanceof RegExp && pattern.test("const { getSecret } = tailor.secretmanager;"),
      ),
    ).toBe(true);
    expect(
      codemod?.sourceStringSuspiciousPatterns?.some(
        (pattern) =>
          pattern instanceof RegExp &&
          pattern.test("const getInvoker = tailor.context.getInvoker;"),
      ),
    ).toBe(true);
    expect(
      codemod?.sourceStringSuspiciousPatterns?.some(
        (pattern) => pattern instanceof RegExp && pattern.test("const { upload } = tailordb.file;"),
      ),
    ).toBe(true);
    expect(
      codemod?.sourceStringSuspiciousPatterns?.some(
        (pattern) => pattern instanceof RegExp && pattern.test("const e: TailorErrors = err;"),
      ),
    ).toBe(true);
    expect(
      codemod?.sourceStringSuspiciousPatterns?.some(
        (pattern) =>
          pattern instanceof RegExp && pattern.test("type U = Promise<tailor.idp.User>;"),
      ),
    ).toBe(true);
    expect(
      codemod?.sourceStringSuspiciousPatterns?.some(
        (pattern) =>
          pattern instanceof RegExp && pattern.test("type Ctor = typeof tailordb.Client;"),
      ),
    ).toBe(true);
    expect(
      codemod?.sourceStringSuspiciousPatterns?.some(
        (pattern) => pattern instanceof RegExp && pattern.test("return tailordb.Client;"),
      ),
    ).toBe(true);
    expect(
      codemod?.sourceStringSuspiciousPatterns?.some(
        (pattern) => pattern instanceof RegExp && pattern.test("foo(tailordb.Client);"),
      ),
    ).toBe(true);
    expect(
      codemod?.sourceStringSuspiciousPatterns?.some(
        (pattern) =>
          pattern instanceof RegExp && pattern.test("type F = () => tailordb.QueryResult<User>;"),
      ),
    ).toBe(true);
    expect(
      codemod?.sourceStringSuspiciousPatterns?.some(
        (pattern) =>
          pattern instanceof RegExp &&
          pattern.test("type R = Promise<tailordb.QueryResult<User>>;"),
      ),
    ).toBe(true);
    expect(codemod?.prompt).toContain("@tailor-platform/sdk/runtime/globals");
  });

  test("leads runtime globals migration with the typed wrappers", () => {
    const codemod = allCodemods.find((entry) => entry.id === "v2/runtime-globals-opt-in");

    expect(codemod?.prompt).toContain("new idp.Client(...)");
    expect(codemod?.examples?.[0]?.after).toContain(
      'import { idp } from "@tailor-platform/sdk/runtime"',
    );
  });

  test("execute-script-arg reviews unresolved arg stringification patterns", () => {
    const executeScriptArg = getApplicableCodemods("1.67.1", "2.0.0").find(
      (codemod) => codemod.id === "v2/execute-script-arg",
    );
    const argPattern = executeScriptArg?.suspiciousPatterns?.find(
      (pattern): pattern is [string, string, RegExp] =>
        Array.isArray(pattern) && pattern[2] instanceof RegExp,
    )?.[2];

    expect(argPattern?.test("arg: value")).toBe(true);
    expect(argPattern?.test("arg : value")).toBe(true);
    expect(argPattern?.test("arg = value")).toBe(true);
    expect(argPattern?.test('"arg" : value')).toBe(true);
    expect(argPattern?.test('["arg"] = value')).toBe(true);
  });

  test("flags principal migration follow-ups for review", () => {
    const codemod = allCodemods.find((entry) => entry.id === "v2/principal-unify");

    expect(codemod?.suspiciousPatterns).toContain("context.user");
    expect(codemod?.suspiciousPatterns).toContain("caller?.");
    expect(codemod?.prompt).toContain("anonymous callers");
  });

  test("open-download-stream review is scoped to deprecated API names", () => {
    const openDownloadStream = getApplicableCodemods("1.67.1", "2.0.0").find(
      (codemod) => codemod.id === "v2/open-download-stream",
    );

    expect(openDownloadStream?.suspiciousPatterns).toEqual(
      expect.arrayContaining(["openDownloadStream", "openFileDownloadStream"]),
    );
  });

  test("auth connection token helper review is scoped to deprecated helper calls", () => {
    const codemod = getApplicableCodemods("1.67.1", "2.0.0-next.2").find(
      (entry) => entry.id === "v2/auth-connection-token-helper",
    );
    const pattern = codemod?.suspiciousPatterns?.[0];

    expect(codemod?.scriptPath).toBe("v2/auth-connection-token-helper/scripts/transform.js");
    expect(codemod?.filePatterns).toContain("**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}");
    expect(pattern).toBeUndefined();
    expect(codemod?.prompt).toContain("@tailor-platform/sdk/runtime");
    expect(codemod?.prompt).toContain("non-call");
    expect(codemod?.prompt).toContain("destructuring");
  });

  test("scans JavaScript sources for attributeList uses", () => {
    const codemod = allCodemods.find((entry) => entry.id === "v3/attribute-list-to-attributes");

    expect(codemod?.filePatterns).toContain("**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}");
  });
});
