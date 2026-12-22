import { describe, expect, test } from "vitest";
import {
  assertValidFieldRenames,
  assertValidNestedMemberRenames,
  assertValidTypeRenames,
  dropSpecApplies,
  findNestedMemberRenameCandidates,
  findRenameCandidates,
  findTypeRenameCandidates,
  isNestedMemberRenameCompatible,
  isRenameCompatible,
  isTypeRenameCompatible,
  nestedMemberDropSpecApplies,
  nestedMemberRenameSpecApplies,
  parseDropOption,
  parseNestedMemberDropOption,
  parseNestedMemberRenameOption,
  parseRenameOption,
  parseTypeDropOption,
  parseTypeRenameOption,
  renameSpecApplies,
  typeDropSpecApplies,
  typeRenameSpecApplies,
} from "./rename-detection";
import { normalizeSchemaSnapshot } from "./snapshot";
import { createMockMigrationDiff } from "./test-helpers/migration-diff";
import type {
  SnapshotFieldConfig,
  SnapshotIndexConfig,
  TailorDBSnapshotType,
} from "./snapshot-types";

const stringField = (overrides: Partial<SnapshotFieldConfig> = {}): SnapshotFieldConfig => ({
  type: "string",
  required: false,
  ...overrides,
});

const snapshotType = (
  name: string,
  overrides: Partial<TailorDBSnapshotType> = {},
): TailorDBSnapshotType => ({
  name,
  pluralForm: `${name}s`,
  fields: {
    id: { type: "uuid", required: true },
    name: stringField(),
  },
  ...overrides,
});

const referenceTo = (
  target: string,
  overrides: Partial<SnapshotFieldConfig> = {},
): SnapshotFieldConfig =>
  stringField({ type: "uuid", foreignKey: true, foreignKeyType: target, ...overrides });

describe("isRenameCompatible", () => {
  test("accepts same type and array-ness", () => {
    expect(isRenameCompatible(stringField(), stringField())).toBe(true);
    expect(isRenameCompatible(stringField({ array: true }), stringField({ array: true }))).toBe(
      true,
    );
  });

  test("accepts required change", () => {
    expect(isRenameCompatible(stringField(), stringField({ required: true }))).toBe(true);
  });

  test("rejects different field types", () => {
    expect(isRenameCompatible(stringField(), stringField({ type: "integer" }))).toBe(false);
  });

  test("rejects different array-ness", () => {
    expect(isRenameCompatible(stringField(), stringField({ array: true }))).toBe(false);
  });

  test("rejects different foreign key targets", () => {
    expect(
      isRenameCompatible(
        stringField({ type: "uuid", foreignKey: true, foreignKeyType: "Company" }),
        stringField({ type: "uuid", foreignKey: true, foreignKeyType: "Team" }),
      ),
    ).toBe(false);
  });

  test("accepts a foreign key target that follows a table rename", () => {
    const renamedTables = new Map([["Company", new Set(["Organization"])]]);
    const nested = (target: string): SnapshotFieldConfig =>
      stringField({ type: "nested", fields: { ownerId: referenceTo(target) } });

    expect(
      isRenameCompatible(referenceTo("Company"), referenceTo("Organization"), renamedTables),
    ).toBe(true);
    expect(isRenameCompatible(nested("Company"), nested("Organization"), renamedTables)).toBe(true);
    expect(isRenameCompatible(referenceTo("Company"), referenceTo("Organization"))).toBe(false);
    expect(isRenameCompatible(referenceTo("Company"), referenceTo("Team"), renamedTables)).toBe(
      false,
    );
    expect(
      isRenameCompatible(referenceTo("Team"), referenceTo("Organization"), renamedTables),
    ).toBe(false);
  });

  test("rejects different foreign key fields", () => {
    expect(
      isRenameCompatible(
        stringField({
          type: "uuid",
          foreignKey: true,
          foreignKeyType: "Company",
          foreignKeyField: "id",
        }),
        stringField({
          type: "uuid",
          foreignKey: true,
          foreignKeyType: "Company",
          foreignKeyField: "slug",
        }),
      ),
    ).toBe(false);
  });

  test("rejects serial fields", () => {
    expect(isRenameCompatible(stringField({ serial: { start: 1 } }), stringField())).toBe(false);
    expect(isRenameCompatible(stringField(), stringField({ serial: { start: 1 } }))).toBe(false);
  });

  test("rejects nested renames whose member structure differs", () => {
    const nested = (fields: Record<string, SnapshotFieldConfig>): SnapshotFieldConfig =>
      stringField({ type: "nested", fields });

    expect(
      isRenameCompatible(
        nested({ legacy: stringField() }),
        nested({ replacement: stringField({ type: "integer" }) }),
      ),
    ).toBe(false);
    expect(
      isRenameCompatible(
        nested({ legacy: stringField() }),
        nested({ legacy: stringField(), extra: stringField() }),
      ),
    ).toBe(false);
    expect(
      isRenameCompatible(
        nested({ legacy: stringField() }),
        nested({ legacy: stringField({ required: true }) }),
      ),
    ).toBe(false);
    expect(
      isRenameCompatible(nested({ legacy: stringField() }), nested({ legacy: stringField() })),
    ).toBe(true);
  });

  test("rejects nested renames whose member decimal scale differs", () => {
    const money = (scale: number): SnapshotFieldConfig =>
      stringField({
        type: "nested",
        fields: { amount: stringField({ type: "decimal", scale }) },
      });
    const wrapped = (scale: number): SnapshotFieldConfig =>
      stringField({ type: "nested", fields: { price: money(scale) } });

    expect(isRenameCompatible(money(6), money(2))).toBe(false);
    expect(isRenameCompatible(wrapped(6), wrapped(2))).toBe(false);
    expect(isRenameCompatible(money(6), money(6))).toBe(true);
    expect(
      isRenameCompatible(
        stringField({ type: "decimal", scale: 6 }),
        stringField({ type: "decimal", scale: 2 }),
      ),
    ).toBe(true);
  });

  test("rejects enum renames that remove values", () => {
    const before = stringField({
      type: "enum",
      allowedValues: [{ value: "A" }, { value: "B" }],
    });
    const shrunk = stringField({ type: "enum", allowedValues: [{ value: "A" }] });
    const grown = stringField({
      type: "enum",
      allowedValues: [{ value: "A" }, { value: "B" }, { value: "C" }],
    });
    expect(isRenameCompatible(before, shrunk)).toBe(false);
    expect(isRenameCompatible(before, grown)).toBe(true);
  });
});

describe("assertValidFieldRenames", () => {
  const snapshot = (fields: Record<string, SnapshotFieldConfig>) =>
    normalizeSchemaSnapshot({
      version: 1,
      namespace: "tailordb",
      createdAt: new Date().toISOString(),
      tables: { User: { name: "User", pluralForm: "Users", fields } },
    });

  test("explains nested member structure incompatibility", () => {
    const nested = (fields: Record<string, SnapshotFieldConfig>): SnapshotFieldConfig =>
      stringField({ type: "nested", fields });

    expect(() =>
      assertValidFieldRenames(
        snapshot({ fullName: nested({ legacy: stringField() }) }),
        snapshot({ displayName: nested({ replacement: stringField() }) }),
        [{ tableName: "User", previousFieldName: "fullName", fieldName: "displayName" }],
      ),
    ).toThrow("nested member names, requiredness, decimal scale, and types must match recursively");
  });

  test("accepts a foreign key field renamed together with the table it points to", () => {
    const tables = (owner: string, fields: Record<string, SnapshotFieldConfig>) =>
      normalizeSchemaSnapshot({
        version: 1,
        namespace: "tailordb",
        createdAt: new Date().toISOString(),
        tables: {
          [owner]: snapshotType(owner),
          Order: { name: "Order", pluralForm: "Orders", fields },
        },
      });
    const previous = tables("User", { userId: referenceTo("User") });
    const current = tables("Person", { personId: referenceTo("Person") });
    const fieldRenames = [
      { tableName: "Order", previousFieldName: "userId", fieldName: "personId" },
    ];

    expect(() =>
      assertValidFieldRenames(previous, current, fieldRenames, [
        { previousTableName: "User", tableName: "Person" },
      ]),
    ).not.toThrow();
    expect(() => assertValidFieldRenames(previous, current, fieldRenames)).toThrow(
      "not rename-compatible",
    );
  });
});

describe("findRenameCandidates", () => {
  test("pairs a removed field with compatible added fields in the same table", () => {
    const diff = createMockMigrationDiff({
      changes: [
        {
          kind: "field_removed",
          tableName: "User",
          fieldName: "fullName",
          before: stringField(),
        },
        {
          kind: "field_added",
          tableName: "User",
          fieldName: "displayName",
          after: stringField(),
        },
        {
          kind: "field_added",
          tableName: "User",
          fieldName: "age",
          after: stringField({ type: "integer" }),
        },
      ],
    });

    const candidates = findRenameCandidates(diff);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.tableName).toBe("User");
    expect(candidates[0]!.removed.fieldName).toBe("fullName");
    expect(candidates[0]!.added.map((a) => a.fieldName)).toEqual(["displayName"]);
  });

  test("does not pair fields across tables", () => {
    const diff = createMockMigrationDiff({
      changes: [
        {
          kind: "field_removed",
          tableName: "User",
          fieldName: "fullName",
          before: stringField(),
        },
        {
          kind: "field_added",
          tableName: "Company",
          fieldName: "displayName",
          after: stringField(),
        },
      ],
    });

    expect(findRenameCandidates(diff)).toHaveLength(0);
  });

  test("returns no candidates when nothing is compatible", () => {
    const diff = createMockMigrationDiff({
      changes: [
        {
          kind: "field_removed",
          tableName: "User",
          fieldName: "fullName",
          before: stringField(),
        },
        {
          kind: "field_added",
          tableName: "User",
          fieldName: "age",
          after: stringField({ type: "integer" }),
        },
      ],
    });

    expect(findRenameCandidates(diff)).toHaveLength(0);
  });

  test("pairs a foreign key field renamed together with the table it points to", () => {
    const fieldChanges = [
      {
        kind: "field_removed",
        tableName: "Order",
        fieldName: "userId",
        before: referenceTo("User"),
      },
      {
        kind: "field_added",
        tableName: "Order",
        fieldName: "personId",
        after: referenceTo("Person"),
      },
    ] as const;
    const removedNames = (
      diff: ReturnType<typeof createMockMigrationDiff>,
      settled?: Parameters<typeof findRenameCandidates>[1],
    ) => findRenameCandidates(diff, settled).map((candidate) => candidate.removed.fieldName);
    const tableRemovedAndAdded = () =>
      createMockMigrationDiff({
        changes: [
          { kind: "table_removed", tableName: "User", before: snapshotType("User") },
          { kind: "table_added", tableName: "Person", after: snapshotType("Person") },
          ...fieldChanges,
        ],
      });

    expect(
      removedNames(
        createMockMigrationDiff({
          changes: [
            {
              kind: "table_renamed",
              tableName: "Person",
              previousTableName: "User",
              before: snapshotType("User"),
              after: snapshotType("Person"),
            },
            ...fieldChanges,
          ],
        }),
      ),
    ).toEqual(["userId"]);
    expect(removedNames(tableRemovedAndAdded())).toEqual(["userId"]);
    expect(
      removedNames(tableRemovedAndAdded(), {
        typeRenames: [{ previousTableName: "User", tableName: "Person" }],
        typeDrops: [],
      }),
    ).toEqual(["userId"]);
    expect(
      removedNames(tableRemovedAndAdded(), { typeRenames: [], typeDrops: [{ tableName: "User" }] }),
    ).toEqual([]);
    expect(
      removedNames(
        createMockMigrationDiff({
          changes: [
            { kind: "table_removed", tableName: "User", before: snapshotType("User") },
            {
              kind: "table_added",
              tableName: "Person",
              after: snapshotType("Person", { fields: { id: { type: "uuid", required: true } } }),
            },
            ...fieldChanges,
          ],
        }),
      ),
    ).toEqual([]);
  });

  test("lists multiple compatible added fields for one removed field", () => {
    const diff = createMockMigrationDiff({
      changes: [
        {
          kind: "field_removed",
          tableName: "User",
          fieldName: "fullName",
          before: stringField(),
        },
        {
          kind: "field_added",
          tableName: "User",
          fieldName: "displayName",
          after: stringField(),
        },
        {
          kind: "field_added",
          tableName: "User",
          fieldName: "nickname",
          after: stringField(),
        },
      ],
    });

    const candidates = findRenameCandidates(diff);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.added.map((a) => a.fieldName)).toEqual(["displayName", "nickname"]);
  });
});

describe("renameSpecApplies", () => {
  const snapshot = (
    fields: Record<string, SnapshotFieldConfig>,
  ): Parameters<typeof renameSpecApplies>[1] => ({
    version: 1,
    namespace: "tailordb",
    createdAt: new Date().toISOString(),
    tables: { User: { name: "User", pluralForm: "Users", fields } },
  });
  const spec = { tableName: "User", previousFieldName: "fullName", fieldName: "displayName" };

  test("matches a removed + added pair", () => {
    expect(
      renameSpecApplies(
        spec,
        snapshot({ fullName: stringField() }),
        snapshot({ displayName: stringField() }),
      ),
    ).toBe(true);
  });

  test("does not match when the old field still exists", () => {
    expect(
      renameSpecApplies(
        spec,
        snapshot({ fullName: stringField() }),
        snapshot({ fullName: stringField(), displayName: stringField() }),
      ),
    ).toBe(false);
  });

  test("does not match when the new field is missing", () => {
    expect(renameSpecApplies(spec, snapshot({ fullName: stringField() }), snapshot({}))).toBe(
      false,
    );
  });

  test("does not match when the type does not exist", () => {
    expect(
      renameSpecApplies(
        { ...spec, tableName: "Ghost" },
        snapshot({ fullName: stringField() }),
        snapshot({ displayName: stringField() }),
      ),
    ).toBe(false);
  });
});

describe("dropSpecApplies", () => {
  const snapshot = (
    fields: Record<string, SnapshotFieldConfig>,
  ): Parameters<typeof dropSpecApplies>[1] => ({
    version: 1,
    namespace: "tailordb",
    createdAt: new Date().toISOString(),
    tables: { User: { name: "User", pluralForm: "Users", fields } },
  });
  const spec = { tableName: "User", fieldName: "fullName" };

  test("matches a removed field", () => {
    expect(dropSpecApplies(spec, snapshot({ fullName: stringField() }), snapshot({}))).toBe(true);
  });

  test("does not match when the field still exists", () => {
    expect(
      dropSpecApplies(
        spec,
        snapshot({ fullName: stringField() }),
        snapshot({ fullName: stringField() }),
      ),
    ).toBe(false);
  });

  test("does not match when the field never existed", () => {
    expect(dropSpecApplies(spec, snapshot({}), snapshot({}))).toBe(false);
  });
});

describe("parseDropOption", () => {
  test("parses Table.field", () => {
    expect(parseDropOption("User.fullName")).toEqual({
      tableName: "User",
      fieldName: "fullName",
    });
  });

  test.each(["User", "User.a.b", "User.a:b", "User..a", ""])(
    "rejects malformed value %j",
    (value) => {
      expect(() => parseDropOption(value)).toThrow("Expected format");
    },
  );
});

describe("parseRenameOption", () => {
  test("parses Table.old:new", () => {
    expect(parseRenameOption("User.fullName:displayName")).toEqual({
      tableName: "User",
      previousFieldName: "fullName",
      fieldName: "displayName",
    });
  });

  test.each(["User", "User.fullName", "User:fullName:displayName", "User..a:b", "a.b:c:d", ""])(
    "rejects malformed value %j",
    (value) => {
      expect(() => parseRenameOption(value)).toThrow("Expected format");
    },
  );

  test("rejects identical old and new names", () => {
    expect(() => parseRenameOption("User.name:name")).toThrow("identical");
  });
});

describe("isTypeRenameCompatible", () => {
  test("accepts identical shapes", () => {
    expect(isTypeRenameCompatible(snapshotType("User"), snapshotType("Person"))).toBe(true);
  });

  test("tolerates name-derived and data-independent differences", () => {
    expect(
      isTypeRenameCompatible(
        snapshotType("User", { description: "old", settings: { aggregation: true } }),
        snapshotType("Person", {
          pluralForm: "People",
          description: "new",
          settings: { aggregation: false },
          permissions: { gql: [] },
        }),
      ),
    ).toBe(true);
  });

  test("accepts self-referential foreign keys retargeted at the new name", () => {
    const withSelfFk = (name: string, target: string) =>
      snapshotType(name, {
        fields: {
          id: { type: "uuid", required: true },
          parentId: stringField({ type: "uuid", foreignKey: true, foreignKeyType: target }),
        },
      });
    expect(isTypeRenameCompatible(withSelfFk("User", "User"), withSelfFk("Person", "Person"))).toBe(
      true,
    );
    expect(isTypeRenameCompatible(withSelfFk("User", "Team"), withSelfFk("Person", "Person"))).toBe(
      false,
    );
  });

  test("accepts a foreign key to another renamed table retargeted at its new name", () => {
    const order = (name: string, target: string, nestedTarget = target) =>
      snapshotType(name, {
        fields: {
          id: { type: "uuid", required: true },
          customerId: referenceTo(target, { required: true }),
          info: stringField({ type: "nested", fields: { customerId: referenceTo(nestedTarget) } }),
        },
      });
    const renamedTables = new Map([["Customer", new Set(["Client"])]]);

    expect(
      isTypeRenameCompatible(
        order("Order", "Customer"),
        order("Purchase", "Client"),
        renamedTables,
      ),
    ).toBe(true);
    expect(isTypeRenameCompatible(order("Order", "Customer"), order("Purchase", "Client"))).toBe(
      false,
    );
    expect(
      isTypeRenameCompatible(
        order("Order", "Customer"),
        order("Purchase", "Client", "Team"),
        renamedTables,
      ),
    ).toBe(false);
  });

  test("rejects differing field sets or field shapes", () => {
    expect(
      isTypeRenameCompatible(
        snapshotType("User"),
        snapshotType("Person", {
          fields: { id: { type: "uuid", required: true }, fullName: stringField() },
        }),
      ),
    ).toBe(false);
    expect(
      isTypeRenameCompatible(
        snapshotType("User"),
        snapshotType("Person", {
          fields: {
            id: { type: "uuid", required: true },
            name: stringField({ type: "integer" }),
          },
        }),
      ),
    ).toBe(false);
  });

  test("rejects required and unique constraint tightening or loosening", () => {
    expect(
      isTypeRenameCompatible(
        snapshotType("User"),
        snapshotType("Person", {
          fields: {
            id: { type: "uuid", required: true },
            name: stringField({ required: true }),
          },
        }),
      ),
    ).toBe(false);
    expect(
      isTypeRenameCompatible(
        snapshotType("User"),
        snapshotType("Person", {
          fields: { id: { type: "uuid", required: true }, name: stringField({ unique: true }) },
        }),
      ),
    ).toBe(false);
  });

  test("rejects nested required and unique constraint differences", () => {
    const withNestedMember = (name: string, member: SnapshotFieldConfig) =>
      snapshotType(name, {
        fields: {
          id: { type: "uuid", required: true },
          profile: stringField({ type: "nested", fields: { value: member } }),
        },
      });

    expect(
      isTypeRenameCompatible(
        withNestedMember("User", stringField()),
        withNestedMember("Person", stringField({ required: true })),
      ),
    ).toBe(false);
    expect(
      isTypeRenameCompatible(
        withNestedMember("User", stringField()),
        withNestedMember("Person", stringField({ unique: true })),
      ),
    ).toBe(false);
  });

  test("rejects a required self-referential foreign key", () => {
    const withSelfFk = (name: string, required: boolean) =>
      snapshotType(name, {
        fields: {
          id: { type: "uuid", required: true },
          parentId: stringField({
            type: "uuid",
            foreignKey: true,
            foreignKeyType: name,
            required,
          }),
        },
      });
    expect(isTypeRenameCompatible(withSelfFk("User", true), withSelfFk("Person", true))).toBe(
      false,
    );
    expect(isTypeRenameCompatible(withSelfFk("User", false), withSelfFk("Person", false))).toBe(
      true,
    );
  });

  test("rejects a required self-referential foreign key inside a nested field", () => {
    const withNestedSelfFk = (name: string, required: boolean) =>
      snapshotType(name, {
        fields: {
          id: { type: "uuid", required: true },
          links: {
            type: "nested",
            required: false,
            array: true,
            fields: {
              parentID: stringField({
                type: "uuid",
                foreignKey: true,
                foreignKeyType: name,
                required,
              }),
            },
          },
        },
      });
    expect(
      isTypeRenameCompatible(withNestedSelfFk("User", true), withNestedSelfFk("Person", true)),
    ).toBe(false);
    expect(
      isTypeRenameCompatible(withNestedSelfFk("User", false), withNestedSelfFk("Person", false)),
    ).toBe(true);
  });

  test("rejects a self-reference keyed to a column that is itself a self-referential foreign key", () => {
    const withKeyedSelfRef = (name: string, aliasIsSelfReference: boolean) =>
      snapshotType(name, {
        fields: {
          id: { type: "uuid", required: true },
          aliasID: stringField({
            type: "uuid",
            unique: true,
            ...(aliasIsSelfReference && { foreignKey: true, foreignKeyType: name }),
          }),
          links: {
            type: "nested",
            required: false,
            array: true,
            fields: {
              parentAliasID: stringField({
                type: "uuid",
                foreignKey: true,
                foreignKeyType: name,
                foreignKeyField: "aliasID",
              }),
            },
          },
        },
      });
    expect(
      isTypeRenameCompatible(withKeyedSelfRef("User", true), withKeyedSelfRef("Person", true)),
    ).toBe(false);
    expect(
      isTypeRenameCompatible(withKeyedSelfRef("User", false), withKeyedSelfRef("Person", false)),
    ).toBe(true);
  });

  test("rejects a nested self-reference inside a field covered by a unique constraint", () => {
    interface WithNestedSelfRefOptions {
      unique?: boolean;
      indexes?: Record<string, { fields: string[]; unique?: boolean }>;
    }
    const withNestedSelfRef = (name: string, options: WithNestedSelfRefOptions) =>
      snapshotType(name, {
        fields: {
          id: { type: "uuid", required: true },
          label: stringField(),
          links: {
            type: "nested",
            required: false,
            ...(options.unique && { unique: true }),
            fields: {
              parentID: stringField({ type: "uuid", foreignKey: true, foreignKeyType: name }),
            },
          },
        },
        ...(options.indexes && { indexes: options.indexes }),
      });
    const compatible = (options: Parameters<typeof withNestedSelfRef>[1]) =>
      isTypeRenameCompatible(
        withNestedSelfRef("User", options),
        withNestedSelfRef("Person", options),
      );

    expect(compatible({ unique: true })).toBe(false);
    expect(compatible({ indexes: { byLinks: { fields: ["links", "label"], unique: true } } })).toBe(
      false,
    );
    expect(compatible({ indexes: { byLinks: { fields: ["links", "label"] } } })).toBe(true);
    expect(compatible({ indexes: { byLabel: { fields: ["label"], unique: true } } })).toBe(true);
    expect(compatible({})).toBe(true);
  });

  test("rejects tables with serial or file fields", () => {
    expect(
      isTypeRenameCompatible(
        snapshotType("User", {
          fields: {
            id: { type: "uuid", required: true },
            code: stringField({ serial: { start: 1 } }),
          },
        }),
        snapshotType("Person", {
          fields: {
            id: { type: "uuid", required: true },
            code: stringField({ serial: { start: 1 } }),
          },
        }),
      ),
    ).toBe(false);
    expect(
      isTypeRenameCompatible(
        snapshotType("User", { files: { avatar: "avatar image" } }),
        snapshotType("Person", { files: { avatar: "avatar image" } }),
      ),
    ).toBe(false);
  });

  test("rejects differing indexes", () => {
    expect(
      isTypeRenameCompatible(
        snapshotType("User", { indexes: { byName: { fields: ["name"] } } }),
        snapshotType("Person"),
      ),
    ).toBe(false);
    expect(
      isTypeRenameCompatible(
        snapshotType("User", { indexes: { byName: { fields: ["name"] } } }),
        snapshotType("Person", { indexes: { byName: { fields: ["name"] } } }),
      ),
    ).toBe(true);
  });

  test("accepts indexes that differ only in field order or an explicit unique: false", () => {
    const withIndex = (name: string, index: SnapshotIndexConfig) =>
      snapshotType(name, { indexes: { byName: index } });
    const before = withIndex("User", { fields: ["id", "name"] });

    expect(isTypeRenameCompatible(before, withIndex("Person", { fields: ["name", "id"] }))).toBe(
      true,
    );
    expect(
      isTypeRenameCompatible(
        before,
        withIndex("Person", { fields: ["id", "name"], unique: false }),
      ),
    ).toBe(true);
    expect(isTypeRenameCompatible(before, withIndex("Person", { fields: ["name"] }))).toBe(false);
    expect(
      isTypeRenameCompatible(before, withIndex("Person", { fields: ["id", "name"], unique: true })),
    ).toBe(false);
    expect(
      isTypeRenameCompatible(
        before,
        snapshotType("Person", { indexes: { byId: { fields: ["id", "name"] } } }),
      ),
    ).toBe(false);
  });

  test("rejects differing decimal scales", () => {
    const withScale = (name: string, scale?: number) =>
      snapshotType(name, {
        fields: {
          id: { type: "uuid", required: true },
          price: stringField({ type: "decimal", ...(scale !== undefined && { scale }) }),
        },
      });
    expect(isTypeRenameCompatible(withScale("User", 2), withScale("Person", 4))).toBe(false);
    expect(isTypeRenameCompatible(withScale("User", 2), withScale("Person", 2))).toBe(true);
  });

  test("rejects differing nested decimal scales", () => {
    const withNestedScale = (name: string, scale: number) =>
      snapshotType(name, {
        fields: {
          id: { type: "uuid", required: true },
          metrics: stringField({
            type: "nested",
            fields: { price: stringField({ type: "decimal", scale }) },
          }),
        },
      });

    expect(isTypeRenameCompatible(withNestedScale("User", 2), withNestedScale("Person", 4))).toBe(
      false,
    );
    expect(isTypeRenameCompatible(withNestedScale("User", 2), withNestedScale("Person", 2))).toBe(
      true,
    );
  });
});

describe("findTypeRenameCandidates", () => {
  test("pairs a removed table with compatible added tables", () => {
    const diff = createMockMigrationDiff({
      changes: [
        { kind: "table_removed", tableName: "User", before: snapshotType("User") },
        { kind: "table_added", tableName: "Person", after: snapshotType("Person") },
        {
          kind: "table_added",
          tableName: "Order",
          after: snapshotType("Order", {
            fields: { id: { type: "uuid", required: true }, total: stringField() },
          }),
        },
      ],
    });

    const candidates = findTypeRenameCandidates(diff);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.removed.tableName).toBe("User");
    expect(candidates[0]!.added.map((a) => a.tableName)).toEqual(["Person"]);
  });

  test("returns no candidates when nothing is compatible", () => {
    const diff = createMockMigrationDiff({
      changes: [
        { kind: "table_removed", tableName: "User", before: snapshotType("User") },
        {
          kind: "table_added",
          tableName: "Order",
          after: snapshotType("Order", {
            fields: { id: { type: "uuid", required: true }, total: stringField() },
          }),
        },
      ],
    });

    expect(findTypeRenameCandidates(diff)).toHaveLength(0);
  });

  test("lists multiple compatible added tables for one removed table", () => {
    const diff = createMockMigrationDiff({
      changes: [
        { kind: "table_removed", tableName: "User", before: snapshotType("User") },
        { kind: "table_added", tableName: "Person", after: snapshotType("Person") },
        { kind: "table_added", tableName: "Member", after: snapshotType("Member") },
      ],
    });

    const candidates = findTypeRenameCandidates(diff);

    expect(candidates).toHaveLength(1);
    expect(candidates[0]!.added.map((a) => a.tableName)).toEqual(["Person", "Member"]);
  });
});

describe("findTypeRenameCandidates for tables that reference each other", () => {
  const withReference = (name: string, field: string, target: string) =>
    snapshotType(name, {
      fields: { id: { type: "uuid", required: true }, [field]: referenceTo(target) },
    });
  const pairs = (
    diff: ReturnType<typeof createMockMigrationDiff>,
    settled?: Parameters<typeof findTypeRenameCandidates>[1],
  ) =>
    findTypeRenameCandidates(diff, settled).map((candidate) => [
      candidate.removed.tableName,
      candidate.added.map((a) => a.tableName),
    ]);
  const bothRemovedAndAdded = () =>
    createMockMigrationDiff({
      changes: [
        { kind: "table_removed", tableName: "Customer", before: snapshotType("Customer") },
        {
          kind: "table_removed",
          tableName: "Order",
          before: withReference("Order", "customerId", "Customer"),
        },
        { kind: "table_added", tableName: "Client", after: snapshotType("Client") },
        {
          kind: "table_added",
          tableName: "Purchase",
          after: withReference("Purchase", "customerId", "Client"),
        },
      ],
    });

  test("pairs a removed table whose foreign key points at another rename candidate", () => {
    expect(pairs(bothRemovedAndAdded())).toEqual([
      ["Customer", ["Client"]],
      ["Order", ["Purchase"]],
    ]);
  });

  test("pairs it once the rename of the table it points at is settled, and not once its removal is", () => {
    expect(
      pairs(bothRemovedAndAdded(), {
        typeRenames: [{ previousTableName: "Customer", tableName: "Client" }],
        typeDrops: [],
      }),
    ).toEqual([["Order", ["Purchase"]]]);
    expect(
      pairs(bothRemovedAndAdded(), { typeRenames: [], typeDrops: [{ tableName: "Customer" }] }),
    ).toEqual([]);
  });

  test("pairs a removed table whose foreign key points at a table the diff records as renamed", () => {
    const diff = createMockMigrationDiff({
      changes: [
        {
          kind: "table_renamed",
          tableName: "Client",
          previousTableName: "Customer",
          before: snapshotType("Customer"),
          after: snapshotType("Client"),
        },
        {
          kind: "table_removed",
          tableName: "Order",
          before: withReference("Order", "customerId", "Customer"),
        },
        {
          kind: "table_added",
          tableName: "Purchase",
          after: withReference("Purchase", "customerId", "Client"),
        },
      ],
    });

    expect(pairs(diff)).toEqual([["Order", ["Purchase"]]]);
  });

  test("pairs no removed table of a cycle whose foreign keys are all required", () => {
    const required = (name: string, field: string, target: string) =>
      snapshotType(name, {
        fields: {
          id: { type: "uuid", required: true },
          [field]: referenceTo(target, { required: true }),
        },
      });
    const diff = createMockMigrationDiff({
      changes: [
        {
          kind: "table_removed",
          tableName: "Customer",
          before: required("Customer", "lastOrderId", "Order"),
        },
        {
          kind: "table_removed",
          tableName: "Order",
          before: required("Order", "customerId", "Customer"),
        },
        {
          kind: "table_added",
          tableName: "Client",
          after: required("Client", "lastOrderId", "Purchase"),
        },
        {
          kind: "table_added",
          tableName: "Purchase",
          after: required("Purchase", "customerId", "Client"),
        },
      ],
    });

    expect(pairs(diff)).toEqual([]);
  });

  test("pairs two removed tables that point at each other", () => {
    const diff = createMockMigrationDiff({
      changes: [
        {
          kind: "table_removed",
          tableName: "Customer",
          before: withReference("Customer", "lastOrderId", "Order"),
        },
        {
          kind: "table_removed",
          tableName: "Order",
          before: withReference("Order", "customerId", "Customer"),
        },
        {
          kind: "table_added",
          tableName: "Client",
          after: withReference("Client", "lastOrderId", "Purchase"),
        },
        {
          kind: "table_added",
          tableName: "Purchase",
          after: withReference("Purchase", "customerId", "Client"),
        },
      ],
    });

    expect(pairs(diff)).toEqual([
      ["Customer", ["Client"]],
      ["Order", ["Purchase"]],
    ]);
  });

  test("does not pair tables whose references would need one removed table renamed to two", () => {
    const twoReferences = (name: string, first: string, second: string) =>
      snapshotType(name, {
        fields: {
          id: { type: "uuid", required: true },
          customerId: referenceTo(first),
          billingId: referenceTo(second),
        },
      });
    const diff = createMockMigrationDiff({
      changes: [
        { kind: "table_removed", tableName: "Customer", before: snapshotType("Customer") },
        {
          kind: "table_removed",
          tableName: "Order",
          before: twoReferences("Order", "Customer", "Customer"),
        },
        { kind: "table_added", tableName: "Client", after: snapshotType("Client") },
        { kind: "table_added", tableName: "Account", after: snapshotType("Account") },
        {
          kind: "table_added",
          tableName: "Purchase",
          after: twoReferences("Purchase", "Client", "Account"),
        },
      ],
    });

    expect(pairs(diff)).toEqual([["Customer", ["Client", "Account"]]]);
  });

  test("does not pair a removed table whose foreign key target has no rename candidate", () => {
    const diff = createMockMigrationDiff({
      changes: [
        { kind: "table_removed", tableName: "Customer", before: snapshotType("Customer") },
        {
          kind: "table_removed",
          tableName: "Order",
          before: withReference("Order", "customerId", "Customer"),
        },
        {
          kind: "table_added",
          tableName: "Client",
          after: snapshotType("Client", { fields: { id: { type: "uuid", required: true } } }),
        },
        {
          kind: "table_added",
          tableName: "Purchase",
          after: withReference("Purchase", "customerId", "Client"),
        },
      ],
    });

    expect(pairs(diff)).toEqual([]);
  });
});

describe("typeRenameSpecApplies", () => {
  const snapshot = (tables: Record<string, TailorDBSnapshotType>) => ({
    version: 1,
    namespace: "tailordb",
    createdAt: new Date().toISOString(),
    tables,
  });
  const spec = { previousTableName: "User", tableName: "Person" };

  test("matches a removed + added pair", () => {
    expect(
      typeRenameSpecApplies(
        spec,
        snapshot({ User: snapshotType("User") }),
        snapshot({ Person: snapshotType("Person") }),
      ),
    ).toBe(true);
  });

  test("does not match when the old type still exists", () => {
    expect(
      typeRenameSpecApplies(
        spec,
        snapshot({ User: snapshotType("User") }),
        snapshot({ User: snapshotType("User"), Person: snapshotType("Person") }),
      ),
    ).toBe(false);
  });

  test("does not match when the new table is missing", () => {
    expect(
      typeRenameSpecApplies(spec, snapshot({ User: snapshotType("User") }), snapshot({})),
    ).toBe(false);
  });
});

describe("assertValidTypeRenames", () => {
  const normalized = (tables: Record<string, TailorDBSnapshotType>) =>
    normalizeSchemaSnapshot({
      version: 1,
      namespace: "tailordb",
      createdAt: new Date().toISOString(),
      tables,
    });

  test("accepts a compatible removed + added pair", () => {
    expect(() =>
      assertValidTypeRenames(
        normalized({ User: snapshotType("User") }),
        normalized({ Person: snapshotType("Person") }),
        [{ previousTableName: "User", tableName: "Person" }],
      ),
    ).not.toThrow();
  });

  test("rejects a type participating in two renames", () => {
    expect(() =>
      assertValidTypeRenames(
        normalized({ User: snapshotType("User") }),
        normalized({ Person: snapshotType("Person") }),
        [
          { previousTableName: "User", tableName: "Person" },
          { previousTableName: "User", tableName: "Person" },
        ],
      ),
    ).toThrow("appears in more than one rename");
  });

  test("rejects a rename whose old type is missing from the previous schema", () => {
    expect(() =>
      assertValidTypeRenames(normalized({}), normalized({ Person: snapshotType("Person") }), [
        { previousTableName: "User", tableName: "Person" },
      ]),
    ).toThrow('table "User" does not exist in the previous schema');
  });

  test("rejects a rename whose new table is missing from the current schema", () => {
    expect(() =>
      assertValidTypeRenames(normalized({ User: snapshotType("User") }), normalized({}), [
        { previousTableName: "User", tableName: "Person" },
      ]),
    ).toThrow('table "Person" does not exist in the current schema');
  });

  test("accepts two renamed tables where one references the other", () => {
    const order = (name: string, target: string) =>
      snapshotType(name, {
        fields: { id: { type: "uuid", required: true }, customerId: referenceTo(target) },
      });
    const previous = normalized({
      Customer: snapshotType("Customer"),
      Order: order("Order", "Customer"),
    });
    const current = normalized({
      Client: snapshotType("Client"),
      Purchase: order("Purchase", "Client"),
    });
    const parent = { previousTableName: "Customer", tableName: "Client" };
    const child = { previousTableName: "Order", tableName: "Purchase" };

    expect(() => assertValidTypeRenames(previous, current, [child, parent])).not.toThrow();
    expect(() => assertValidTypeRenames(previous, current, [child])).toThrow(
      "Cannot rename Order:Purchase: the tables are not rename-compatible",
    );
  });

  test("rejects two renamed tables whose foreign keys to each other are all required", () => {
    const required = (name: string, field: string, target: string) =>
      snapshotType(name, {
        fields: {
          id: { type: "uuid", required: true },
          [field]: referenceTo(target, { required: true }),
        },
      });
    const previous = normalized({
      Customer: required("Customer", "lastOrderId", "Order"),
      Order: required("Order", "customerId", "Customer"),
    });
    const current = normalized({
      Client: required("Client", "lastOrderId", "Purchase"),
      Purchase: required("Purchase", "customerId", "Client"),
    });

    expect(() =>
      assertValidTypeRenames(previous, current, [
        { previousTableName: "Customer", tableName: "Client" },
        { previousTableName: "Order", tableName: "Purchase" },
      ]),
    ).toThrow("require each other");
  });

  test("explains shape incompatibility", () => {
    expect(() =>
      assertValidTypeRenames(
        normalized({ User: snapshotType("User") }),
        normalized({
          Person: snapshotType("Person", {
            fields: { id: { type: "uuid", required: true }, fullName: stringField() },
          }),
        }),
        [{ previousTableName: "User", tableName: "Person" }],
      ),
    ).toThrow("not rename-compatible");
  });
});

describe("parseTypeRenameOption", () => {
  test("parses OldTable:NewTable", () => {
    expect(parseTypeRenameOption("User:Person")).toEqual({
      previousTableName: "User",
      tableName: "Person",
    });
  });

  test.each(["User", "User:Person:Extra", "User.name:Person", ":Person", "User:", ""])(
    "rejects malformed value %j",
    (value) => {
      expect(() => parseTypeRenameOption(value)).toThrow("Expected format");
    },
  );

  test("rejects identical old and new names", () => {
    expect(() => parseTypeRenameOption("User:User")).toThrow("identical");
  });
});

describe("parseTypeDropOption", () => {
  test("parses Table", () => {
    expect(parseTypeDropOption("User")).toEqual({ tableName: "User" });
  });

  test.each(["User.name", "User:Person", ""])("rejects malformed value %j", (value) => {
    expect(() => parseTypeDropOption(value)).toThrow("Expected format");
  });
});

describe("typeDropSpecApplies", () => {
  const snapshot = (tables: Record<string, TailorDBSnapshotType>) => ({
    version: 1,
    namespace: "tailordb",
    createdAt: new Date().toISOString(),
    tables,
  });

  test("matches a removed table", () => {
    expect(
      typeDropSpecApplies(
        { tableName: "User" },
        snapshot({ User: snapshotType("User") }),
        snapshot({}),
      ),
    ).toBe(true);
  });

  test("does not match when the type still exists", () => {
    expect(
      typeDropSpecApplies(
        { tableName: "User" },
        snapshot({ User: snapshotType("User") }),
        snapshot({ User: snapshotType("User") }),
      ),
    ).toBe(false);
  });
});

describe("parseNestedMemberRenameOption", () => {
  test("parses Table.field.member:newName", () => {
    expect(parseNestedMemberRenameOption("User.address.zip:zipCode")).toEqual({
      tableName: "User",
      fieldName: "address",
      previousPath: ["zip"],
      path: ["zipCode"],
    });
  });

  test("keeps the parent path of a deeper member", () => {
    expect(parseNestedMemberRenameOption("User.address.geo.lat:latitude")).toEqual({
      tableName: "User",
      fieldName: "address",
      previousPath: ["geo", "lat"],
      path: ["geo", "latitude"],
    });
  });

  test.each([
    "User.address:zip",
    "User.address.zip:geo.code",
    "User..zip:a",
    "User.address.zip",
    "",
  ])("rejects malformed value %j", (value) => {
    expect(() => parseNestedMemberRenameOption(value)).toThrow("Expected format");
  });

  test("rejects identical old and new names", () => {
    expect(() => parseNestedMemberRenameOption("User.address.zip:zip")).toThrow("identical");
  });
});

describe("parseNestedMemberDropOption", () => {
  test("parses Table.field.member", () => {
    expect(parseNestedMemberDropOption("User.address.geo.lat")).toEqual({
      tableName: "User",
      fieldName: "address",
      path: ["geo", "lat"],
    });
  });

  test.each(["User.address", "User", "User..zip", "User.address.zip:code"])(
    "rejects malformed value %j",
    (value) => {
      expect(() => parseNestedMemberDropOption(value)).toThrow("Expected format");
    },
  );
});

describe("isNestedMemberRenameCompatible", () => {
  test("accepts an identical member configuration", () => {
    expect(isNestedMemberRenameCompatible(stringField(), stringField())).toBe(true);
  });

  test("tolerates description differences", () => {
    expect(
      isNestedMemberRenameCompatible(stringField(), stringField({ description: "renamed" })),
    ).toBe(true);
  });

  test.each<[string, SnapshotFieldConfig]>([
    ["type", stringField({ type: "integer" })],
    ["required", stringField({ required: true })],
    ["array", stringField({ array: true })],
    ["hooks", stringField({ hooks: { create: { expr: "return 1" } } })],
    ["validate", stringField({ validate: [{ script: { expr: "true" }, errorMessage: "x" }] })],
  ])("rejects a %s difference", (_name, after) => {
    expect(isNestedMemberRenameCompatible(stringField(), after)).toBe(false);
  });

  test("tolerates index, unique, and vector differences like a top-level rename", () => {
    for (const after of [
      stringField({ index: true }),
      stringField({ unique: true }),
      stringField({ vector: true }),
    ]) {
      expect(isNestedMemberRenameCompatible(stringField(), after)).toBe(true);
    }
  });

  test("rejects differing decimal scales and serial members", () => {
    const decimal = (scale: number) => stringField({ type: "decimal", scale });
    expect(isNestedMemberRenameCompatible(decimal(6), decimal(2))).toBe(false);
    expect(isNestedMemberRenameCompatible(decimal(2), decimal(2))).toBe(true);
    const serial = stringField({ type: "integer", serial: { start: 1, maxValue: 10 } });
    expect(isNestedMemberRenameCompatible(serial, serial)).toBe(false);
  });

  test("rejects removed enum values but accepts added ones", () => {
    const status = (values: string[]) =>
      stringField({ type: "enum", allowedValues: values.map((value) => ({ value })) });
    expect(isNestedMemberRenameCompatible(status(["A", "B"]), status(["A"]))).toBe(false);
    expect(isNestedMemberRenameCompatible(status(["A"]), status(["A", "B"]))).toBe(true);
  });
});

describe("findNestedMemberRenameCandidates", () => {
  const nested = (fields: Record<string, SnapshotFieldConfig>): SnapshotFieldConfig =>
    stringField({ type: "nested", fields });

  test("pairs a removed member with compatible added siblings", () => {
    const diff = createMockMigrationDiff({
      changes: [
        {
          kind: "field_modified",
          tableName: "User",
          fieldName: "address",
          before: nested({ zip: stringField(), city: stringField() }),
          after: nested({
            zipCode: stringField(),
            postal: stringField({ type: "integer" }),
            city: stringField(),
          }),
        },
      ],
    });

    expect(findNestedMemberRenameCandidates(diff)).toEqual([
      {
        tableName: "User",
        fieldName: "address",
        previousPath: ["zip"],
        removed: stringField(),
        added: ["zipCode"],
      },
    ]);
  });

  test("pairs members only within the same parent", () => {
    const diff = createMockMigrationDiff({
      changes: [
        {
          kind: "field_modified",
          tableName: "User",
          fieldName: "address",
          before: nested({ geo: nested({ lat: stringField() }) }),
          after: nested({ geo: nested({ latitude: stringField() }), lat: stringField() }),
        },
      ],
    });

    expect(findNestedMemberRenameCandidates(diff)).toEqual([
      {
        tableName: "User",
        fieldName: "address",
        previousPath: ["geo", "lat"],
        removed: stringField(),
        added: ["latitude"],
      },
    ]);
  });

  test("ignores removals without a compatible sibling", () => {
    const diff = createMockMigrationDiff({
      changes: [
        {
          kind: "field_modified",
          tableName: "User",
          fieldName: "address",
          before: nested({ zip: stringField() }),
          after: nested({ code: stringField({ type: "integer" }) }),
        },
      ],
    });

    expect(findNestedMemberRenameCandidates(diff)).toEqual([]);
  });
});

describe("nested member rename specs", () => {
  const nestedSnapshot = (fields: Record<string, SnapshotFieldConfig>) =>
    normalizeSchemaSnapshot({
      version: 1,
      namespace: "tailordb",
      createdAt: "2026-01-01T00:00:00.000Z",
      tables: {
        User: snapshotType("User", {
          fields: {
            id: { type: "uuid", required: true },
            address: stringField({ type: "nested", fields }),
          },
        }),
      },
    });
  const spec = {
    tableName: "User",
    fieldName: "address",
    previousPath: ["zip"],
    path: ["zipCode"],
  };

  test("nestedMemberRenameSpecApplies matches a removed + added member pair", () => {
    const previous = nestedSnapshot({ zip: stringField() });
    const current = nestedSnapshot({ zipCode: stringField() });
    expect(nestedMemberRenameSpecApplies(spec, previous, current)).toBe(true);
    expect(nestedMemberRenameSpecApplies(spec, previous, previous)).toBe(false);
    expect(nestedMemberRenameSpecApplies(spec, current, current)).toBe(false);
  });

  test("nestedMemberDropSpecApplies matches a removed member", () => {
    const previous = nestedSnapshot({ zip: stringField() });
    const current = nestedSnapshot({});
    const drop = { tableName: "User", fieldName: "address", path: ["zip"] };
    expect(nestedMemberDropSpecApplies(drop, previous, current)).toBe(true);
    expect(nestedMemberDropSpecApplies(drop, previous, previous)).toBe(false);
  });

  test("nestedMemberDropSpecApplies rejects a member whose parent was removed", () => {
    const previous = nestedSnapshot({
      geo: stringField({ type: "nested", fields: { lat: stringField() } }),
    });
    const current = nestedSnapshot({});
    const drop = { tableName: "User", fieldName: "address", path: ["geo", "lat"] };
    expect(nestedMemberDropSpecApplies(drop, previous, current)).toBe(false);
    expect(nestedMemberDropSpecApplies({ ...drop, path: ["geo"] }, previous, current)).toBe(true);
  });

  test.each(["root array", "parent array", "parent type"])(
    "rejects a rename with a changed %s",
    (kind) => {
      const previous = nestedSnapshot({
        geo: stringField({ type: "nested", fields: { zip: stringField() } }),
      });
      const current = nestedSnapshot({
        geo: stringField({ type: "nested", fields: { zipCode: stringField() } }),
      });
      if (kind === "root array") current.tables.User!.fields.address!.array = true;
      if (kind === "parent array") current.tables.User!.fields.address!.fields!.geo!.array = true;
      if (kind === "parent type") current.tables.User!.fields.address!.fields!.geo!.type = "string";
      expect(() =>
        assertValidNestedMemberRenames(previous, current, [
          {
            ...spec,
            previousPath: ["geo", "zip"],
            path: ["geo", "zipCode"],
          },
        ]),
      ).toThrow("ancestor");
    },
  );

  test("assertValidNestedMemberRenames accepts a compatible pair", () => {
    expect(() =>
      assertValidNestedMemberRenames(
        nestedSnapshot({ zip: stringField() }),
        nestedSnapshot({ zipCode: stringField() }),
        [spec],
      ),
    ).not.toThrow();
  });

  test.each<
    [string, Record<string, SnapshotFieldConfig>, Record<string, SnapshotFieldConfig>, string]
  >([
    ["missing old member", {}, { zipCode: stringField() }, "does not exist in the previous schema"],
    [
      "old member still present",
      { zip: stringField() },
      { zip: stringField(), zipCode: stringField() },
      "still exists",
    ],
    ["missing new member", { zip: stringField() }, {}, "does not exist in the current schema"],
    [
      "new member already present",
      { zip: stringField(), zipCode: stringField() },
      { zipCode: stringField() },
      "already exists",
    ],
    [
      "incompatible members",
      { zip: stringField() },
      { zipCode: stringField({ required: true }) },
      "not rename-compatible",
    ],
  ])("rejects %s", (_name, before, after, message) => {
    expect(() =>
      assertValidNestedMemberRenames(nestedSnapshot(before), nestedSnapshot(after), [spec]),
    ).toThrow(message);
  });

  test("rejects a member used in two renames", () => {
    expect(() =>
      assertValidNestedMemberRenames(
        nestedSnapshot({ zip: stringField(), postal: stringField() }),
        nestedSnapshot({ zipCode: stringField() }),
        [spec, { ...spec, previousPath: ["postal"] }],
      ),
    ).toThrow("appears in more than one rename");
  });

  test("rejects a rename across different parents", () => {
    expect(() =>
      assertValidNestedMemberRenames(
        nestedSnapshot({ zip: stringField(), geo: stringField({ type: "nested", fields: {} }) }),
        nestedSnapshot({ geo: stringField({ type: "nested", fields: { zip: stringField() } }) }),
        [{ ...spec, path: ["geo", "zip"] }],
      ),
    ).toThrow("same parent");
  });
});
