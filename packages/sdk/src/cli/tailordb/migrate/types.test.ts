import { Code, ConnectError } from "@connectrpc/connect";
import { describe, expect, test } from "vitest";
import {
  enumValueInUseError,
  preconditionFailureError,
  requiredFieldNullValuesError,
} from "#/cli/commands/tailordb/migrate/test-helpers/platform-errors";
import { errorToJson } from "#/cli/errors/error-json";
import {
  isValidMigrationNumber,
  formatMigrationNumber,
  getMigrationFilePath,
  getMigrationDirPath,
  MIGRATION_NUMBER_PATTERN,
  SCHEMA_FILE_NAME,
  DIFF_FILE_NAME,
  MIGRATE_FILE_NAME,
  DB_TYPES_FILE_NAME,
} from "./snapshot";
import {
  sanitizeMigrationLabel,
  parseMigrationLabelNumber,
  executionIdToLabel,
  parseExecutionLabel,
  MAX_LABEL_LENGTH,
  handlePreconditionViolation,
  parseMigrationHistoryId,
} from "./types";

describe("migration constants", () => {
  test("MAX_LABEL_LENGTH should be 63 (Kubernetes limit)", () => {
    expect(MAX_LABEL_LENGTH).toBe(63);
  });

  test("sanitizeMigrationLabel prefixes the label with 'm'", () => {
    expect(sanitizeMigrationLabel(1)).toBe("m0001");
  });

  test.each([
    ["0001", true],
    ["0100", true],
    ["9999", true],
    ["001", false],
    ["00001", false],
    ["test", false],
    ["", false],
  ])("MIGRATION_NUMBER_PATTERN.test(%j) is %s", (value, expected) => {
    expect(MIGRATION_NUMBER_PATTERN.test(value)).toBe(expected);
  });

  test("file names should be correct for directory structure", () => {
    expect(SCHEMA_FILE_NAME).toBe("schema.json");
    expect(DIFF_FILE_NAME).toBe("diff.json");
    expect(MIGRATE_FILE_NAME).toBe("migrate.ts");
    expect(DB_TYPES_FILE_NAME).toBe("db.ts");
  });
});

describe("isValidMigrationNumber", () => {
  test.each([
    ["0001", true],
    ["0002", true],
    ["0100", true],
    ["9999", true],
    ["001", false], // Too short
    ["1", false], // Too short
    ["00001", false], // Too long
    ["test", false], // Non-numeric
    ["000a", false], // Non-numeric
    ["", false], // Empty string
    ["20260107-123456_test", false], // Old format (timestamp-based)
  ])("isValidMigrationNumber(%j) is %s", (value, expected) => {
    expect(isValidMigrationNumber(value)).toBe(expected);
  });
});

describe("formatMigrationNumber", () => {
  test.each([
    [1, "0001"],
    [2, "0002"],
    [10, "0010"],
    [100, "0100"],
    [1000, "1000"],
    [9999, "9999"],
  ])("formatMigrationNumber(%i) is %j", (value, expected) => {
    expect(formatMigrationNumber(value)).toBe(expected);
  });
});

describe("sanitizeMigrationLabel", () => {
  test.each([
    [1, "m0001"],
    [2, "m0002"],
    [100, "m0100"],
    [9999, "m9999"],
  ])("adds prefix and formats migration number %i as %j", (value, expected) => {
    expect(sanitizeMigrationLabel(value)).toBe(expected);
  });

  test("produces labels that match Kubernetes label pattern", () => {
    // Pattern: ^[a-z][a-z0-9_-]{0,62}
    const result = sanitizeMigrationLabel(1);
    expect(/^[a-z][a-z0-9_-]{0,62}$/.test(result)).toBe(true);
  });
});

describe("parseMigrationLabelNumber", () => {
  test.each([
    ["m0001", 1],
    ["m0002", 2],
    ["m0100", 100],
    ["m9999", 9999],
  ])("parses migration number %j as %i", (label, expected) => {
    expect(parseMigrationLabelNumber(label)).toBe(expected);
  });

  test.each([
    ["0001"], // Missing prefix
    ["x0001"], // Wrong prefix
    ["m"], // No number
    [""],
    ["m0001-extra"], // Trailing garbage
    ["m1x"], // Non-digit suffix
    ["m10000"], // Out of range
  ])("returns null for invalid label %j", (label) => {
    expect(parseMigrationLabelNumber(label)).toBe(null);
  });
});

describe("getMigrationDirPath", () => {
  test.each([
    [0, "/migrations/tailordb/0000"],
    [1, "/migrations/tailordb/0001"],
    [10, "/migrations/tailordb/0010"],
  ])("returns correct directory path for number %i", (number, expected) => {
    expect(getMigrationDirPath("/migrations/tailordb", number)).toBe(expected);
  });
});

describe("getMigrationFilePath", () => {
  test.each([
    [0, "schema", "/migrations/tailordb/0000/schema.json"],
    [1, "schema", "/migrations/tailordb/0001/schema.json"],
    [1, "diff", "/migrations/tailordb/0001/diff.json"],
    [2, "diff", "/migrations/tailordb/0002/diff.json"],
    [1, "migrate", "/migrations/tailordb/0001/migrate.ts"],
    [3, "migrate", "/migrations/tailordb/0003/migrate.ts"],
    [1, "db", "/migrations/tailordb/0001/db.ts"],
  ] as const)("returns correct path for number %i, kind %s", (number, kind, expected) => {
    expect(getMigrationFilePath("/migrations/tailordb", number, kind)).toBe(expected);
  });
});

describe("execution labels", () => {
  const executionId = "0190f3a2-7c1e-7d4b-9a6f-1b2c3d4e5f60";

  test("round-trips an execution id through a label-safe value", () => {
    const label = executionIdToLabel(executionId);
    expect(label).toBe("e0190f3a27c1e7d4b9a6f1b2c3d4e5f60");
    expect(label).toMatch(/^[a-z][a-z0-9_-]{0,62}$/);
    expect(parseExecutionLabel(label)).toBe(executionId);
  });

  test("rejects values that are not an encoded execution id", () => {
    expect(parseExecutionLabel("e1234")).toBeNull();
    expect(parseExecutionLabel(executionIdToLabel(executionId).slice(1))).toBeNull();
    expect(parseExecutionLabel("e0190F3A27C1E7D4B9A6F1B2C3D4E5F60")).toBeNull();
  });
});

describe("parseMigrationHistoryId", () => {
  test.each([
    ["h1a2b3", "h1a2b3"],
    ["", null],
    ["1abc", null],
    ["H1a2", null],
    [`h${"0".repeat(63)}`, null],
  ])("%s → %s", (label, expected) => {
    expect(parseMigrationHistoryId(label)).toBe(expected);
  });
});

describe("handlePreconditionViolation", () => {
  const suggestions = {
    requiredFieldHasNullValues: "Fill in the records.",
    enumValueInUse: "Change the records.",
  };

  function thrownBy(handle: () => unknown): unknown {
    try {
      handle();
    } catch (error) {
      return error;
    }
    throw new Error("expected the handler to throw");
  }

  test.each([
    [
      "records without a value block making a field required",
      requiredFieldNullValuesError(),
      "TAILORDB_REQUIRED_FIELD_HAS_NULL_VALUES",
      "Fill in the records.",
    ],
    [
      "records holding a removed enum value block the update",
      enumValueInUseError(),
      "TAILORDB_ENUM_VALUE_IN_USE",
      "Change the records.",
    ],
  ])("carries a code and its remediation when %s", (_case, error, code, suggestion) => {
    const thrown = thrownBy(() => handlePreconditionViolation(error, suggestions));

    expect(thrown).toBe(error);
    expect(errorToJson(thrown).error).toMatchObject({ code, suggestion });
  });

  const refusalMessage = requiredFieldNullValuesError().rawMessage;

  test.each([
    [
      "without a PreconditionFailure detail",
      new ConnectError(refusalMessage, Code.FailedPrecondition),
    ],
    [
      "for another violation type",
      preconditionFailureError(refusalMessage, "ANOTHER_VIOLATION", "note"),
    ],
  ])("adds nothing to a failed precondition %s", (_case, error) => {
    const thrown = thrownBy(() => handlePreconditionViolation(error, suggestions));

    expect(thrown).toBe(error);
    expect(errorToJson(thrown).error).toEqual({
      code: "RPC_FAILED_PRECONDITION",
      message: error.message,
    });
  });
});
