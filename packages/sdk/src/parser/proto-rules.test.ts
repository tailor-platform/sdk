import { CreateApplicationRequestSchema } from "@tailor-platform/tailor-proto/application_pb";
import { SetMetadataRequestSchema } from "@tailor-platform/tailor-proto/metadata_pb";
import { describe, expect, test } from "vitest";
import { requestFieldViolations } from "./proto-rules";

const APPLICATION_NAME = [CreateApplicationRequestSchema.field.applicationName] as const;
const LABELS = [SetMetadataRequestSchema.field.labels] as const;

describe("requestFieldViolations", () => {
  test("reports the rules a value breaks in its field, and none of the other fields'", () => {
    expect(requestFieldViolations(APPLICATION_NAME, "myApp")).toEqual([
      expect.objectContaining({
        message: "does not match regex pattern `^[a-z0-9][a-z0-9-]{1,28}[a-z0-9]$`",
      }),
    ]);
    expect(requestFieldViolations(APPLICATION_NAME, "my-app")).toEqual([]);
  });

  test("tells a map key's violations from its value's", () => {
    expect(requestFieldViolations(LABELS, { Key: "value" })).toEqual([
      expect.objectContaining({ forKey: true, key: "Key" }),
    ]);
    expect(requestFieldViolations(LABELS, { key: "1value" })).toEqual([
      expect.objectContaining({ forKey: false, key: "key" }),
    ]);
  });
});
