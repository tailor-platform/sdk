import { describe, expect, test } from "vitest";
import { AppConfigSchema } from "./schema";

describe("AppConfigSchema", () => {
  test("accepts a minimal valid config", () => {
    const result = AppConfigSchema.safeParse({ name: "my-app" });
    expect(result.success).toBe(true);
  });

  test("accepts a config with auto-generated UUID id", () => {
    const result = AppConfigSchema.safeParse({
      id: "c98794dd-9bf1-480f-a5c9-bf92b3679d42",
      name: "my-app",
    });
    expect(result.success).toBe(true);
  });

  test("rejects an id that is not a UUID", () => {
    const result = AppConfigSchema.safeParse({
      id: "not-a-uuid",
      name: "my-app",
    });
    expect(result.success).toBe(false);
    if (result.success) {
      throw new Error("Expected AppConfigSchema parsing to fail");
    }
    expect(result.error.issues[0]?.path).toEqual(["id"]);
  });

  test("rejects when name is missing", () => {
    const result = AppConfigSchema.safeParse({});
    expect(result.success).toBe(false);
  });

  test("rejects when name is an empty string", () => {
    const result = AppConfigSchema.safeParse({ name: "" });
    expect(result.success).toBe(false);
  });

  test("passes through builder-bearing fields without validating their shape", () => {
    const result = AppConfigSchema.safeParse({
      name: "my-app",
      auth: { __builder: Symbol("auth") },
      idp: [{ __builder: Symbol("idp") }],
      staticWebsites: [{ __builder: Symbol("ws") }],
    });
    expect(result.success).toBe(true);
  });

  test("rejects unknown top-level fields", () => {
    const result = AppConfigSchema.safeParse({
      name: "my-app",
      futureField: "ok",
    });
    expect(result.success).toBe(false);
    if (result.success) {
      throw new Error("Expected AppConfigSchema parsing to fail");
    }
    expect(result.error.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: "unrecognized_keys",
          keys: ["futureField"],
        }),
      ]),
    );
  });

  test("rejects when env value type is unsupported", () => {
    const result = AppConfigSchema.safeParse({
      name: "my-app",
      env: { foo: { nested: true } },
    });
    expect(result.success).toBe(false);
  });

  test("accepts supported log levels case-insensitively", () => {
    const result = AppConfigSchema.safeParse({
      name: "my-app",
      logLevel: "warn",
    });
    expect(result.success).toBe(true);
  });

  test("rejects unsupported log levels", () => {
    const result = AppConfigSchema.safeParse({
      name: "my-app",
      logLevel: "OFF",
    });
    expect(result.success).toBe(false);
    if (result.success) {
      throw new Error("Expected AppConfigSchema parsing to fail");
    }
    expect(result.error.issues[0]?.path).toEqual(["logLevel"]);
  });

  describe("metadata", () => {
    function parseMetadata(metadata: unknown) {
      return AppConfigSchema.safeParse({ name: "my-app", metadata });
    }

    test("accepts label-shaped keys and values", () => {
      const result = parseMetadata({
        "erp-kit-version": "v1-2-3",
        team: "",
        a_b: "x",
        [`a${"b".repeat(62)}`]: `v${"1".repeat(62)}`,
      });
      expect(result.success).toBe(true);
    });

    test("accepts an empty record", () => {
      expect(parseMetadata({}).success).toBe(true);
    });

    test.each([
      ["camelCase", "erpKit"],
      ["a leading digit", "1abc"],
      ["a leading hyphen", "-abc"],
      ["a dot", "erp.kit"],
      ["an empty key", ""],
      ["64 characters", `a${"b".repeat(63)}`],
    ])("rejects a key with %s", (_case, key) => {
      const result = parseMetadata({ [key]: "ok" });
      expect(result.success).toBe(false);
      if (result.success) {
        throw new Error("Expected AppConfigSchema parsing to fail");
      }
      expect(result.error.issues[0]?.path).toEqual(["metadata", key]);
      expect(result.error.issues[0]?.message).toBe(
        "'metadata' key does not match regex pattern `^[a-z][a-z0-9_-]{0,62}$`",
      );
    });

    test("rejects keys reserved for the SDK", () => {
      const result = parseMetadata({ "sdk-version": "v9-9-9" });
      expect(result.success).toBe(false);
      if (result.success) {
        throw new Error("Expected AppConfigSchema parsing to fail");
      }
      expect(result.error.issues[0]?.path).toEqual(["metadata", "sdk-version"]);
      expect(result.error.issues[0]?.message).toContain("sdk-");
    });

    test.each([
      ["a dotted version", "1.2.3"],
      ["a leading digit", "1-2-3"],
      ["uppercase", "V1"],
      ["64 characters", `v${"1".repeat(63)}`],
    ])("rejects a value with %s", (_case, value) => {
      const result = parseMetadata({ "erp-kit-version": value });
      expect(result.success).toBe(false);
      if (result.success) {
        throw new Error("Expected AppConfigSchema parsing to fail");
      }
      expect(result.error.issues[0]?.path).toEqual(["metadata", "erp-kit-version"]);
      expect(result.error.issues[0]?.message).toBe(
        "'metadata' value does not match regex pattern `^$|^[a-z][a-z0-9_-]{0,62}$`",
      );
    });

    test("reports only the key rule for an invalid key with the reserved prefix", () => {
      const result = parseMetadata({ "sdk-Bad": "ok" });

      expect(result.error?.issues.map(({ message }) => message)).toEqual([
        "'metadata' key does not match regex pattern `^[a-z][a-z0-9_-]{0,62}$`",
      ]);
    });

    test("reports both an invalid value and the reserved prefix of its key", () => {
      const result = parseMetadata({ "sdk-version": "1.2.3" });

      expect(result.error?.issues.map(({ message }) => message)).toEqual([
        "'metadata' value does not match regex pattern `^$|^[a-z][a-z0-9_-]{0,62}$`",
        "'metadata' keys starting with 'sdk-' are reserved for the SDK.",
      ]);
    });

    test("rejects non-string values", () => {
      expect(parseMetadata({ count: 1 }).success).toBe(false);
    });

    test("leaves the entry count to the platform", () => {
      const entries = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`key-${i}`, "v"]));

      expect(parseMetadata(entries).success).toBe(true);
    });
  });

  describe("buildOptions", () => {
    function parseBuildOptions(buildOptions: unknown, topLevel: Record<string, unknown> = {}) {
      return AppConfigSchema.safeParse({ name: "my-app", ...topLevel, buildOptions });
    }

    function firstIssue(result: ReturnType<typeof parseBuildOptions>) {
      if (result.success) {
        throw new Error("Expected AppConfigSchema parsing to fail");
      }
      return result.error.issues[0];
    }

    test("accepts inlineSourcemap, logLevel, and allowedRuntimeGlobals", () => {
      expect(
        parseBuildOptions({
          inlineSourcemap: false,
          logLevel: "warn",
          allowedRuntimeGlobals: { "@ai-sdk/gateway": ["Buffer"], "@ai-sdk/provider-utils": true },
        }).success,
      ).toBe(true);
    });

    test("accepts inlineSourcemapDependencySources", () => {
      expect(parseBuildOptions({ inlineSourcemapDependencySources: true }).success).toBe(true);
    });

    test("accepts a package list for inlineSourcemapDependencySources", () => {
      expect(
        parseBuildOptions({ inlineSourcemapDependencySources: ["kysely", "@scope/lib"] }).success,
      ).toBe(true);
    });

    test("rejects a package list with a non-string entry", () => {
      expect(parseBuildOptions({ inlineSourcemapDependencySources: [1] }).success).toBe(false);
    });

    test("rejects a non-boolean inlineSourcemapDependencySources", () => {
      expect(
        firstIssue(parseBuildOptions({ inlineSourcemapDependencySources: "yes" }))?.path,
      ).toEqual(["buildOptions", "inlineSourcemapDependencySources"]);
    });

    test("accepts include and exclude globs for inlineSourcemapProjectSources", () => {
      expect(
        parseBuildOptions({
          inlineSourcemapProjectSources: { include: ["src/**"], exclude: ["src/generated/**"] },
        }).success,
      ).toBe(true);
    });

    test("rejects an unknown key in inlineSourcemapProjectSources", () => {
      expect(
        parseBuildOptions({ inlineSourcemapProjectSources: { ignore: ["src/**"] } }).success,
      ).toBe(false);
    });

    test("rejects unknown fields", () => {
      expect(parseBuildOptions({ minify: false }).success).toBe(false);
    });

    describe("treeshake", () => {
      const parseTreeshake = (treeshake: unknown) => parseBuildOptions({ treeshake });

      test("accepts each treeshake switch as a boolean", () => {
        expect(
          parseTreeshake({
            moduleSideEffects: false,
            annotations: true,
            unknownGlobalSideEffects: false,
            propertyReadSideEffects: false,
          }).success,
        ).toBe(true);
      });

      test("rejects a treeshake option the SDK does not expose, so a typo cannot silently do nothing", () => {
        expect(firstIssue(parseTreeshake({ manualPureFunctions: ["db.string"] }))?.path).toEqual([
          "buildOptions",
          "treeshake",
        ]);
      });

      test("rejects a switch that is not a boolean", () => {
        expect(firstIssue(parseTreeshake({ propertyReadSideEffects: "false" }))?.path).toEqual([
          "buildOptions",
          "treeshake",
          "propertyReadSideEffects",
        ]);
      });
    });

    test("rejects unsupported log levels", () => {
      expect(firstIssue(parseBuildOptions({ logLevel: "OFF" }))?.path).toEqual([
        "buildOptions",
        "logLevel",
      ]);
    });

    test.each(["inlineSourcemap", "logLevel"] as const)(
      "rejects %s set both at the top level and in buildOptions instead of picking one",
      (field) => {
        const value = field === "inlineSourcemap" ? false : "WARN";
        const issue = firstIssue(parseBuildOptions({ [field]: value }, { [field]: value }));

        expect(issue?.path).toEqual([field]);
        expect(issue?.message).toContain(`buildOptions.${field}`);
      },
    );

    test("does not accept allowedRuntimeGlobals at the top level", () => {
      expect(
        AppConfigSchema.safeParse({
          name: "my-app",
          allowedRuntimeGlobals: { "@ai-sdk/gateway": ["Buffer"] },
        }).success,
      ).toBe(false);
    });

    describe("allowedRuntimeGlobals", () => {
      const parseAllowedRuntimeGlobals = (allowedRuntimeGlobals: unknown) =>
        parseBuildOptions({ allowedRuntimeGlobals });

      test("rejects false, which would read as an opt-out that does nothing", () => {
        expect(parseAllowedRuntimeGlobals({ "@ai-sdk/gateway": false }).success).toBe(false);
      });

      test("rejects a name that is not a Node-only global, so a typo cannot silently allow nothing", () => {
        const issue = firstIssue(parseAllowedRuntimeGlobals({ "@ai-sdk/gateway": ["buffer"] }));

        expect(issue?.path).toEqual([
          "buildOptions",
          "allowedRuntimeGlobals",
          "@ai-sdk/gateway",
          0,
        ]);
        expect(issue?.message).toContain("buffer");
      });
    });
  });
});

describe("AppConfigSchema defaultDateRepresentation", () => {
  test('accepts "temporal"', () => {
    expect(
      AppConfigSchema.safeParse({ name: "my-app", defaultDateRepresentation: "temporal" }).success,
    ).toBe(true);
  });

  test('accepts "date"', () => {
    expect(
      AppConfigSchema.safeParse({ name: "my-app", defaultDateRepresentation: "date" }).success,
    ).toBe(true);
  });

  test.each(["string", "legacy", true])("rejects %j", (value) => {
    const result = AppConfigSchema.safeParse({ name: "my-app", defaultDateRepresentation: value });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("Expected AppConfigSchema parsing to fail");
    expect(result.error.issues[0]?.path).toEqual(["defaultDateRepresentation"]);
  });
});

describe("AppConfigSchema defaultDecimalRepresentation", () => {
  test('accepts "decimal"', () => {
    expect(
      AppConfigSchema.safeParse({ name: "my-app", defaultDecimalRepresentation: "decimal" })
        .success,
    ).toBe(true);
  });

  test.each(["string", "legacy", true])("rejects %j", (value) => {
    const result = AppConfigSchema.safeParse({
      name: "my-app",
      defaultDecimalRepresentation: value,
    });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("Expected AppConfigSchema parsing to fail");
    expect(result.error.issues[0]?.path).toEqual(["defaultDecimalRepresentation"]);
  });
});

describe("AppConfigSchema maintenanceMode", () => {
  test.each([false, "migration", "deploy"])("accepts %j", (value) => {
    expect(AppConfigSchema.safeParse({ name: "my-app", maintenanceMode: value }).success).toBe(
      true,
    );
  });

  test.each([true, "always", null])("rejects %j", (value) => {
    const result = AppConfigSchema.safeParse({ name: "my-app", maintenanceMode: value });
    expect(result.success).toBe(false);
    if (result.success) throw new Error("Expected AppConfigSchema parsing to fail");
    expect(result.error.issues[0]?.path).toEqual(["maintenanceMode"]);
    expect(result.error.issues[0]?.message).toBe(
      `'maintenanceMode' must be false, "migration", or "deploy".`,
    );
  });
});
