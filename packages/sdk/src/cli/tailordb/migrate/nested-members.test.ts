import { describe, expect, test } from "vitest";
import { areOwnFieldConfigsDifferent, collectNestedMemberChanges } from "./nested-members";
import type { SnapshotFieldConfig } from "./snapshot-types";

const str: SnapshotFieldConfig = { type: "string", required: false };
const nested = (fields: Record<string, SnapshotFieldConfig>): SnapshotFieldConfig => ({
  type: "nested",
  required: false,
  fields,
});

describe("collectNestedMemberChanges", () => {
  test("returns nothing for identical nested structures", () => {
    expect(collectNestedMemberChanges(nested({ zip: str }), nested({ zip: str }))).toEqual([]);
  });

  test("reports removed, added, and modified members at one level", () => {
    const changes = collectNestedMemberChanges(
      nested({ zip: str, city: str }),
      nested({ zipCode: str, city: { type: "string", required: true } }),
    );

    expect(changes).toEqual([
      { kind: "removed", path: ["zip"], before: str },
      { kind: "added", path: ["zipCode"], after: str },
      { kind: "modified", path: ["city"], before: str, after: { type: "string", required: true } },
    ]);
  });

  test("recurses into members present on both sides without duplicating the ancestor", () => {
    const changes = collectNestedMemberChanges(
      nested({ geo: nested({ lat: str, lng: str }) }),
      nested({ geo: nested({ lat: str }) }),
    );

    expect(changes).toEqual([{ kind: "removed", path: ["geo", "lng"], before: str }]);
  });

  test("reports an ancestor whose own configuration changed alongside member changes", () => {
    const changes = collectNestedMemberChanges(
      nested({ geo: nested({ lat: str }) }),
      nested({ geo: { ...nested({}), description: "Coordinates" } }),
    );

    expect(changes.map((c) => [c.kind, c.path.join(".")])).toEqual([
      ["removed", "geo.lat"],
      ["modified", "geo"],
    ]);
  });

  test("collapses a removed or added subtree into a single entry", () => {
    const changes = collectNestedMemberChanges(
      nested({ geo: nested({ lat: str, lng: str }) }),
      nested({ office: nested({ floor: str }) }),
    );

    expect(changes.map((c) => [c.kind, c.path.join(".")])).toEqual([
      ["removed", "geo"],
      ["added", "office"],
    ]);
  });

  test("detects removal of a member named like an inherited object property", () => {
    const changes = collectNestedMemberChanges(
      nested({ constructor: str, toString: str }),
      nested({ toString: str }),
    );

    expect(changes).toEqual([{ kind: "removed", path: ["constructor"], before: str }]);
  });

  test("ignores enum value order when deciding whether a member is modified", () => {
    const status = (values: string[]): SnapshotFieldConfig => ({
      type: "enum",
      required: false,
      allowedValues: values.map((value) => ({ value })),
    });
    const changes = collectNestedMemberChanges(
      nested({ status: status(["A", "B"]), zip: str }),
      nested({ status: status(["B", "A"]) }),
    );

    expect(changes).toEqual([{ kind: "removed", path: ["zip"], before: str }]);
  });

  test("treats an absent boolean modifier and an explicit false as the same configuration", () => {
    const changes = collectNestedMemberChanges(
      nested({ zip: { type: "string", required: false, index: false }, city: str }),
      nested({ zip: str }),
    );

    expect(changes).toEqual([{ kind: "removed", path: ["city"], before: str }]);
  });

  test("treats a member whose type changed as one modification without descending", () => {
    const changes = collectNestedMemberChanges(
      nested({ geo: nested({ lat: str, lng: str }) }),
      nested({ geo: str }),
    );

    expect(changes).toEqual([
      { kind: "modified", path: ["geo"], before: nested({ lat: str, lng: str }), after: str },
    ]);
  });

  test("does not diff members when the field's own type changed", () => {
    expect(collectNestedMemberChanges(nested({ zip: str }), str)).toEqual([]);
  });
});

describe("areOwnFieldConfigsDifferent", () => {
  const withDefault = (type: string, value: unknown): SnapshotFieldConfig => ({
    type,
    required: true,
    default: value,
  });

  test.each([
    { kind: "a Date", type: "datetime", value: new Date("2024-01-01T00:00:00.000Z") },
    { kind: "an array of Dates", type: "datetime", value: [new Date("2024-01-01T00:00:00.000Z")] },
    { kind: "Infinity", type: "float", value: Infinity },
    { kind: "NaN", type: "float", value: Number.NaN },
    { kind: "zero", type: "integer", value: 0 },
    { kind: "an empty string", type: "string", value: "" },
  ])("reads a default of $kind the same once schema.json stored it", ({ type, value }) => {
    const declared = withDefault(type, value);
    const stored = JSON.parse(JSON.stringify(declared)) as SnapshotFieldConfig;

    expect(areOwnFieldConfigsDifferent(stored, declared)).toBe(false);
    expect(areOwnFieldConfigsDifferent(declared, stored)).toBe(false);
  });

  test.each([
    { change: "another value", before: "pending", after: "done" },
    { change: "another type of value", before: "1", after: 1 },
    { change: "another instant", before: "2024-01-01T00:00:00.000Z", after: new Date(0) },
    { change: "a default where there was none", before: undefined, after: 0 },
    { change: "no default where there was one", before: false, after: undefined },
  ])("detects $change as a changed default", ({ before, after }) => {
    expect(
      areOwnFieldConfigsDifferent(withDefault("string", before), withDefault("string", after)),
    ).toBe(true);
  });
});
