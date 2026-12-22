import { describe, expect, test } from "vitest";
import { adoptRecordedScripts } from "./snapshot-script-compatibility";
import type { SnapshotFieldConfig, TailorDBSnapshotType } from "./snapshot-types";

function table(
  fields: Record<string, SnapshotFieldConfig>,
  extra: Partial<TailorDBSnapshotType> = {},
): TailorDBSnapshotType {
  return { name: "Post", pluralForm: "Posts", fields, ...extra };
}

const hooked = (expr: string): SnapshotFieldConfig => ({
  type: "string",
  required: true,
  hooks: { create: { expr } },
});

describe("adoptRecordedScripts", () => {
  test("takes the recorded spelling when the scripts parse to the same tree", () => {
    const local = table({ title: hooked("_value.trim()") });
    const recorded = table({ title: hooked("(_value.trim())") });

    expect(adoptRecordedScripts(local, recorded).fields.title?.hooks).toEqual(
      recorded.fields.title?.hooks,
    );
  });

  test("takes the recorded spelling inside nested fields and table-level scripts", () => {
    const nested = (expr: string): SnapshotFieldConfig => ({
      type: "nested",
      required: true,
      fields: { title: hooked(expr) },
    });
    const local = table(
      { meta: nested("_value.trim()") },
      { typeValidateExpr: "(({ value }) => value)({ value: _value })" },
    );
    const recorded = table(
      { meta: nested("(_value.trim())") },
      { typeValidateExpr: "(({ value })=>value)({ value: _value })" },
    );

    const adopted = adoptRecordedScripts(local, recorded);

    expect(adopted.fields.meta?.fields?.title?.hooks).toEqual(
      recorded.fields.meta?.fields?.title?.hooks,
    );
    expect(adopted.typeValidateExpr).toBe(recorded.typeValidateExpr);
  });

  test("keeps the local table when a script differs in syntax", () => {
    const local = table({ title: hooked("_value.trim()") });
    const recorded = table({ title: hooked("_value.toLowerCase()") });

    expect(adoptRecordedScripts(local, recorded)).toBe(local);
  });

  test("keeps the other properties of the local table", () => {
    const local = table({
      title: hooked("_value.trim()"),
      body: { type: "string", required: false },
    });
    const recorded = table({ title: hooked("(_value.trim())") });

    const adopted = adoptRecordedScripts(local, recorded);

    expect(adopted.fields.body).toEqual(local.fields.body);
  });
});
