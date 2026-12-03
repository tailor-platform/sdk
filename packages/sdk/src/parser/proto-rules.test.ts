import { CreateApplicationRequestSchema } from "@tailor-platform/tailor-proto/application_pb";
import { SetMetadataRequestSchema } from "@tailor-platform/tailor-proto/metadata_pb";
import { CreateTailorDBReplicationRequestSchema } from "@tailor-platform/tailor-proto/tailordb_pb";
import { TailorDBReplicationSchema } from "@tailor-platform/tailor-proto/tailordb_resource_pb";
import { CreateWorkflowRequestSchema } from "@tailor-platform/tailor-proto/workflow_pb";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { requestFieldViolations, withRequestFieldRules } from "./proto-rules";

const APPLICATION_NAME = [CreateApplicationRequestSchema.field.applicationName] as const;
const LABELS = [SetMetadataRequestSchema.field.labels] as const;

describe("requestFieldViolations", () => {
  test("reports the rules a value breaks in its field, and none of the other fields'", () => {
    expect(requestFieldViolations(APPLICATION_NAME, "myApp")).toEqual([
      expect.objectContaining({
        ruleId: "string.pattern",
        message: "does not match regex pattern `^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$`",
        path: [],
      }),
    ]);
    expect(requestFieldViolations(APPLICATION_NAME, "my-app")).toEqual([]);
  });

  test("tells a map key's violations from its value's", () => {
    expect(requestFieldViolations(LABELS, { Key: "value" })).toEqual([
      expect.objectContaining({ forKey: true, path: ["Key"] }),
    ]);
    expect(requestFieldViolations(LABELS, { key: "1value" })).toEqual([
      expect.objectContaining({ forKey: false, path: ["key"] }),
    ]);
  });

  test("leaves out the rules of the other fields of a nested message", () => {
    const tablePrefix = [
      CreateTailorDBReplicationRequestSchema.field.replication,
      TailorDBReplicationSchema.field.tablePrefix,
    ] as const;

    expect(requestFieldViolations(tablePrefix, "events_")).toEqual([]);
  });

  test("reports a nested message's field and message rules below the field", () => {
    const violations = requestFieldViolations([CreateWorkflowRequestSchema.field.retryPolicy], {
      maxRetries: 11,
      initialBackoff: { seconds: 10n },
      maxBackoff: { seconds: 5n },
      backoffMultiplier: 1,
    });

    expect(violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ruleId: "int32.gte_lte", path: ["maxRetries"] }),
        expect.objectContaining({ ruleId: "backoff_consistency", path: [] }),
      ]),
    );
  });
});

describe("withRequestFieldRules", () => {
  const schema = withRequestFieldRules(z.string(), [
    CreateApplicationRequestSchema.field.applicationName,
  ]);

  test("describes a known pattern in words", () => {
    expect(schema.safeParse("myApp").error?.issues).toEqual([
      expect.objectContaining({
        path: [],
        message:
          "must be 3-30 lowercase letters, digits, or hyphens, starting and ending with a letter or digit",
      }),
    ]);
  });

  test("keeps the value's type", () => {
    expect(schema.parse("my-app")).toBe("my-app");
  });
});
