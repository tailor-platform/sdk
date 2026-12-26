import { describe, expect, test } from "vitest";
import { db } from "#/configure/services/tailordb/schema";
import { parseTypes } from "#/parser/service/tailordb/type-parser";
import { toSchemaOutputs } from "#/utils/test/internal";
import { SCHEMA_SNAPSHOT_VERSION } from "./diff-calculator";
import { createSnapshotFromLocalTypes } from "./snapshot-local";
import {
  generateTailorDBTypeManifestFromSnapshot,
  generateAllTypeManifestsFromSnapshot,
  compareSnapshotWithRemote,
} from "./snapshot-manifest";
import type { SchemaSnapshot, TailorDBSnapshotType, SnapshotRecordPermission } from "./snapshot";

describe("snapshot-manifest", () => {
  function createTestSnapshotType(
    name: string,
    overrides: Partial<TailorDBSnapshotType> = {},
  ): TailorDBSnapshotType {
    return {
      name,
      pluralForm: `${name}s`,
      fields: {
        id: { type: "uuid", required: true },
        name: { type: "string", required: true },
      },
      ...overrides,
    };
  }

  function createTestSnapshot(
    tables: Record<string, TailorDBSnapshotType>,
    namespace = "tailordb",
  ): SchemaSnapshot {
    return {
      version: SCHEMA_SNAPSHOT_VERSION,
      namespace,
      createdAt: new Date().toISOString(),
      tables,
    };
  }

  describe("generateTailorDBTypeManifestFromSnapshot", () => {
    test("keeps the checked migration's script hash when the loader prints different whitespace", () => {
      const recorded = createTestSnapshotType("User", {
        typeHookExpr: { create: "(({ input })=>({ name: input.name }))({ input: _input })" },
      });
      const local = createTestSnapshotType("User", {
        typeHookExpr: { create: "(({ input }) => ({ name: input.name }))({ input: _input })" },
      });
      const deployed = generateTailorDBTypeManifestFromSnapshot(recorded);
      expect(generateTailorDBTypeManifestFromSnapshot(local).schema?.typeHook).not.toEqual(
        deployed.schema?.typeHook,
      );
      const planned = generateTailorDBTypeManifestFromSnapshot(local, {
        checkedScriptSource: recorded,
        subscribed: true,
      });
      expect(planned.schema?.typeHook).toEqual(deployed.schema?.typeHook);
      expect(planned.schema?.settings?.publishRecordEvents).toBe(true);
    });

    test("keeps the recorded spelling in the local field order when the local fields are ordered differently", () => {
      const hooked = (expr: string) => ({
        type: "string",
        required: true,
        hooks: { create: { expr } },
      });
      const table = (fields: TailorDBSnapshotType["fields"]) =>
        createTestSnapshotType("User", { fields });

      const planned = generateTailorDBTypeManifestFromSnapshot(
        table({ first: hooked("'a'"), last: hooked("'b'") }),
        { checkedScriptSource: table({ last: hooked("('b')"), first: hooked("('a')") }) },
      );

      expect(planned.schema?.typeHook).toEqual(
        generateTailorDBTypeManifestFromSnapshot(
          table({ first: hooked("('a')"), last: hooked("('b')") }),
        ).schema?.typeHook,
      );
    });

    test("uses the local scripts when they differ from the recorded ones beyond printing", () => {
      const recorded = createTestSnapshotType("User", {
        typeHookExpr: { create: "(({ input })=>({ name: input.name }))({ input: _input })" },
      });
      const local = createTestSnapshotType("User", {
        typeHookExpr: { create: "(({ input }) => ({ name: input.title }))({ input: _input })" },
      });

      const planned = generateTailorDBTypeManifestFromSnapshot(local, {
        checkedScriptSource: recorded,
      });

      expect(planned.schema?.typeHook).toEqual(
        generateTailorDBTypeManifestFromSnapshot(local).schema?.typeHook,
      );
    });

    test("generates basic type manifest with required fields", () => {
      const snapshotType = createTestSnapshotType("User", {
        fields: {
          id: { type: "uuid", required: true },
          name: { type: "string", required: true },
          email: { type: "string", required: false },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.name).toBe("User");
      expect(manifest.schema?.fields).toHaveProperty("name");
      expect(manifest.schema?.fields).toHaveProperty("email");
      expect(manifest.schema?.fields).not.toHaveProperty("id");
      expect(manifest.schema?.fields?.name?.required).toBe(true);
      expect(manifest.schema?.fields?.email?.required).toBe(false);
    });

    test("generates plural form correctly", () => {
      const snapshotType = createTestSnapshotType("User");
      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.schema?.settings?.pluralForm).toBe("users");
    });

    test("uses custom plural form when provided", () => {
      const snapshotType = createTestSnapshotType("User", {
        pluralForm: "UserList",
      });
      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.schema?.settings?.pluralForm).toBe("userList");
    });

    test("includes description when provided", () => {
      const snapshotType = createTestSnapshotType("User", {
        description: "A user in the system",
      });
      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.schema?.description).toBe("A user in the system");
    });

    test.each([
      { subscribed: true, expected: true },
      { subscribed: false, expected: false },
    ])(
      "sets publishRecordEvents to $expected from options.subscribed=$subscribed",
      ({ subscribed, expected }) => {
        const snapshotType = createTestSnapshotType("User");

        const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType, {
          subscribed,
        });

        expect(manifest.schema?.settings?.publishRecordEvents).toBe(expected);
      },
    );

    test.each([
      { publishEvents: true, expected: true },
      { publishEvents: false, expected: false },
    ])(
      "reads publishEvents=$publishEvents from snapshot settings as $expected",
      ({ publishEvents, expected }) => {
        const snapshotType = createTestSnapshotType("User", { settings: { publishEvents } });

        const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

        expect(manifest.schema?.settings?.publishRecordEvents).toBe(expected);
      },
    );

    test("prioritizes snapshot settings.publishEvents over options.subscribed", () => {
      const snapshotType = createTestSnapshotType("User", {
        settings: { publishEvents: true },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType, {
        subscribed: false,
      });

      expect(manifest.schema?.settings?.publishRecordEvents).toBe(true);
    });

    test("handles enum fields with allowed values", () => {
      const snapshotType = createTestSnapshotType("Task", {
        fields: {
          id: { type: "uuid", required: true },
          status: {
            type: "enum",
            required: true,
            allowedValues: [
              { value: "PENDING", description: "Task is pending" },
              { value: "IN_PROGRESS" },
              { value: "DONE" },
            ],
          },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.schema?.fields?.status?.type).toBe("enum");
      expect(manifest.schema?.fields?.status?.allowedValues).toHaveLength(3);
      expect(manifest.schema?.fields?.status?.allowedValues?.[0]?.value).toBe("PENDING");
    });

    test("handles array fields", () => {
      const snapshotType = createTestSnapshotType("User", {
        fields: {
          id: { type: "uuid", required: true },
          tags: { type: "string", required: false, array: true },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.schema?.fields?.tags?.array).toBe(true);
    });

    test("preserves a field named __proto__", () => {
      const snapshotType = createTestSnapshotType("User", {
        fields: Object.fromEntries([
          ["id", { type: "uuid", required: true }],
          ["__proto__", { type: "string", required: false }],
        ]),
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(Object.hasOwn(manifest.schema?.fields ?? {}, "__proto__")).toBe(true);
      expect(manifest.schema?.fields?.__proto__?.type).toBe("string");
    });

    test("records a nested field named __proto__ as an own manifest property", () => {
      const snapshotType = createTestSnapshotType("User", {
        fields: {
          id: { type: "uuid", required: true },
          profile: {
            type: "nested",
            required: false,
            fields: Object.fromEntries([["__proto__", { type: "string", required: false }]]),
          },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);
      const nestedFields = manifest.schema?.fields?.profile?.fields ?? {};

      expect(Object.hasOwn(nestedFields, "__proto__")).toBe(true);
      expect(Object.getPrototypeOf(nestedFields)).toBe(Object.prototype);
      expect(nestedFields["__proto__"]?.type).toBe("string");
    });

    test("handles foreign key relationships", () => {
      const snapshotType = createTestSnapshotType("Post", {
        fields: {
          id: { type: "uuid", required: true },
          authorId: {
            type: "uuid",
            required: true,
            foreignKey: true,
            foreignKeyType: "User",
            foreignKeyField: "id",
          },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.schema?.fields?.authorId?.foreignKey).toBe(true);
      expect(manifest.schema?.fields?.authorId?.foreignKeyType).toBe("User");
      expect(manifest.schema?.fields?.authorId?.foreignKeyField).toBe("id");
    });

    test("sends the foreign key of a field inside a nested field", () => {
      const snapshotType = createTestSnapshotType("Order", {
        fields: {
          id: { type: "uuid", required: true },
          items: {
            type: "nested",
            required: true,
            array: true,
            fields: {
              ownerID: {
                type: "uuid",
                required: true,
                foreignKey: true,
                foreignKeyType: "User",
                foreignKeyField: "id",
              },
              note: { type: "string", required: false },
            },
          },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      const inner = manifest.schema?.fields?.items?.fields;
      expect(inner?.ownerID).toMatchObject({
        foreignKey: true,
        foreignKeyType: "User",
        foreignKeyField: "id",
        index: false,
        unique: false,
      });
      expect(inner?.note?.foreignKey).toBe(false);
    });

    test("sends a unique field inside a nested field as unique and indexed", () => {
      const snapshotType = createTestSnapshotType("Order", {
        fields: {
          id: { type: "uuid", required: true },
          info: {
            type: "nested",
            required: true,
            fields: {
              code: { type: "string", required: true, unique: true, index: true },
              note: { type: "string", required: false },
            },
          },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      const inner = manifest.schema?.fields?.info?.fields;
      expect(inner?.code).toMatchObject({ unique: true, index: true });
      expect(inner?.note).toMatchObject({ unique: false, index: false });
    });

    test("sends an indexed field inside a nested field as indexed but not unique", () => {
      const snapshotType = createTestSnapshotType("Order", {
        fields: {
          id: { type: "uuid", required: true },
          info: {
            type: "nested",
            required: true,
            fields: { tag: { type: "string", required: true, index: true } },
          },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.schema?.fields?.info?.fields?.tag).toMatchObject({
        index: true,
        unique: false,
      });
    });

    test("carries .unique() written inside db.object() from the table definition to the manifest", () => {
      const order = db.table("Order", {
        info: db.object({ code: db.string().unique() }),
      });

      const parsed = parseTypes(toSchemaOutputs({ Order: order }), "tailordb");
      const { tables } = createSnapshotFromLocalTypes(parsed, "tailordb");
      const manifest = generateTailorDBTypeManifestFromSnapshot(tables.Order!);

      expect(manifest.schema?.fields?.info?.fields?.code).toMatchObject({
        unique: true,
        index: true,
      });
    });

    test("sends the foreign key of one member and the unique and index settings of another from the same db.object()", () => {
      const user = db.table("User", { name: db.string() });
      const order = db.table("Order", {
        info: db.object({
          ownerID: db.uuid().relation({ type: "keyOnly", toward: { table: user } }),
          code: db.string().unique(),
          tag: db.string({ optional: true }).index(),
        }),
      });

      const parsed = parseTypes(toSchemaOutputs({ User: user, Order: order }), "tailordb");
      const { tables } = createSnapshotFromLocalTypes(parsed, "tailordb");
      const members = generateTailorDBTypeManifestFromSnapshot(tables.Order!).schema?.fields?.info
        ?.fields;

      expect(members?.ownerID).toMatchObject({
        foreignKey: true,
        foreignKeyType: "User",
        foreignKeyField: "id",
        index: false,
        unique: false,
      });
      expect(members?.code).toMatchObject({ foreignKey: false, index: true, unique: true });
      expect(members?.tag).toMatchObject({ foreignKey: false, index: true, unique: false });
    });

    test("carries a relation written inside db.object() from the table definition to the manifest", () => {
      const user = db.table("User", { name: db.string() });
      const order = db.table("Order", {
        items: db.object(
          { ownerID: db.uuid().relation({ type: "keyOnly", toward: { table: user } }) },
          { array: true },
        ),
      });

      const parsed = parseTypes(toSchemaOutputs({ User: user, Order: order }), "tailordb");
      const { tables } = createSnapshotFromLocalTypes(parsed, "tailordb");
      const manifest = generateTailorDBTypeManifestFromSnapshot(tables.Order!);

      expect(manifest.schema?.fields?.items?.fields?.ownerID).toMatchObject({
        foreignKey: true,
        foreignKeyType: "User",
        foreignKeyField: "id",
      });
    });

    test("handles indexes", () => {
      const snapshotType = createTestSnapshotType("User", {
        indexes: {
          email_unique: {
            fields: ["email"],
            unique: true,
          },
          name_status: {
            fields: ["name", "status"],
            unique: false,
          },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.schema?.indexes?.email_unique?.fieldNames).toEqual(["email"]);
      expect(manifest.schema?.indexes?.email_unique?.unique).toBe(true);
      expect(manifest.schema?.indexes?.name_status?.fieldNames).toEqual(["name", "status"]);
      expect(manifest.schema?.indexes?.name_status?.unique).toBe(false);
    });

    test("records an index named __proto__ as an own manifest property", () => {
      const snapshotType = createTestSnapshotType("User", {
        indexes: Object.fromEntries([["__proto__", { fields: ["name"], unique: true }]]),
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);
      const indexes = manifest.schema?.indexes ?? {};

      expect(Object.hasOwn(indexes, "__proto__")).toBe(true);
      expect(Object.getPrototypeOf(indexes)).toBe(Object.prototype);
      expect(indexes["__proto__"]?.fieldNames).toEqual(["name"]);
    });

    test("handles file fields", () => {
      const snapshotType = createTestSnapshotType("Document", {
        files: {
          attachment: "Document attachment",
          thumbnail: "",
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.schema?.files?.attachment?.description).toBe("Document attachment");
      expect(manifest.schema?.files?.thumbnail?.description).toBe("");
    });

    test("records a file named __proto__ as an own manifest property", () => {
      const snapshotType = createTestSnapshotType("Document", {
        files: Object.fromEntries([["__proto__", "Document attachment"]]),
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);
      const files = manifest.schema?.files ?? {};

      expect(Object.hasOwn(files, "__proto__")).toBe(true);
      expect(Object.getPrototypeOf(files)).toBe(Object.prototype);
      expect(files["__proto__"]?.description).toBe("Document attachment");
    });

    test("handles forward relationships", () => {
      const snapshotType = createTestSnapshotType("Post", {
        forwardRelationships: {
          author: {
            targetType: "User",
            targetField: "id",
            sourceField: "authorId",
            isArray: false,
            description: "Post author",
          },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.schema?.relationships?.author?.refType).toBe("User");
      expect(manifest.schema?.relationships?.author?.array).toBe(false);
    });

    test("records a forward relationship named __proto__ as an own manifest property", () => {
      const snapshotType = createTestSnapshotType("Post", {
        forwardRelationships: Object.fromEntries([
          [
            "__proto__",
            {
              targetType: "User",
              targetField: "authorId",
              sourceField: "id",
              isArray: false,
              description: "Post author",
            },
          ],
        ]),
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);
      const relationships = manifest.schema?.relationships ?? {};

      expect(Object.hasOwn(relationships, "__proto__")).toBe(true);
      expect(Object.getPrototypeOf(relationships)).toBe(Object.prototype);
      expect(relationships["__proto__"]?.refType).toBe("User");
    });

    test("handles backward relationships", () => {
      const snapshotType = createTestSnapshotType("User", {
        backwardRelationships: {
          posts: {
            targetType: "Post",
            targetField: "authorId",
            sourceField: "id",
            isArray: true,
            description: "User posts",
          },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.schema?.relationships?.posts?.refType).toBe("Post");
      expect(manifest.schema?.relationships?.posts?.array).toBe(true);
    });

    test("records a backward relationship named __proto__ as an own manifest property", () => {
      const snapshotType = createTestSnapshotType("User", {
        backwardRelationships: Object.fromEntries([
          [
            "__proto__",
            {
              targetType: "Post",
              targetField: "authorId",
              sourceField: "id",
              isArray: true,
              description: "User posts",
            },
          ],
        ]),
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);
      const relationships = manifest.schema?.relationships ?? {};

      expect(Object.hasOwn(relationships, "__proto__")).toBe(true);
      expect(Object.getPrototypeOf(relationships)).toBe(Object.prototype);
      expect(relationships["__proto__"]?.refType).toBe("Post");
    });

    test("handles record permissions", () => {
      const permission: SnapshotRecordPermission = {
        create: [
          {
            conditions: [[{ user: "role" }, "eq", "admin"]],
            permit: "allow",
            description: "Only admins can create",
          },
        ],
        read: [],
        update: [],
        delete: [],
      };

      const snapshotType = createTestSnapshotType("User", {
        permissions: { record: permission },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.schema?.permission?.create).toHaveLength(1);
    });

    test("applies gqlOperations from options", () => {
      const snapshotType = createTestSnapshotType("User");

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType, {
        namespaceGqlOperations: {
          create: true,
          update: true,
          delete: false,
          read: true,
        },
      });

      expect(manifest.schema?.settings?.disableGqlOperations?.create).toBe(false);
      expect(manifest.schema?.settings?.disableGqlOperations?.delete).toBe(true);
    });

    test.each([
      { read: true, readDisabled: false },
      { read: false, readDisabled: true },
    ])(
      "suppresses create, update, and delete but keeps read as the snapshot sets it (read=$read)",
      ({ read, readDisabled }) => {
        const snapshotType = createTestSnapshotType("User", {
          settings: { gqlOperations: { create: true, update: true, delete: true, read } },
        });

        const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType, {
          suppressGqlMutations: true,
        });

        expect(manifest.schema?.settings?.disableGqlOperations).toEqual({
          create: true,
          update: true,
          delete: true,
          read: readDisabled,
        });
      },
    );

    test("suppresses bulk upsert together with GraphQL operations", () => {
      const snapshotType = createTestSnapshotType("User", {
        settings: { bulkUpsert: true },
      });

      const restricted = generateTailorDBTypeManifestFromSnapshot(snapshotType, {
        suppressGqlMutations: true,
      });
      const restored = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(restricted.schema?.settings?.bulkUpsert).toBe(false);
      expect(restored.schema?.settings?.bulkUpsert).toBe(true);
    });

    test("aggregates field hooks into a table-level hook script", () => {
      const snapshotType = createTestSnapshotType("User", {
        fields: {
          id: { type: "uuid", required: true },
          updatedAt: {
            type: "datetime",
            required: true,
            hooks: {
              create: { expr: "now()" },
              update: { expr: "now()" },
            },
          },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.schema?.fields?.updatedAt?.optionalOnCreate).toBe(true);
      expect(manifest.schema?.fields?.updatedAt?.hooks).toBeUndefined();

      // They are aggregated into a single table-level script that binds a shared
      // timestamp once and dispatches each field's hook.
      const createHook = manifest.schema?.typeHook?.create?.expr ?? "";
      expect(createHook).toContain("const _now = new Date()");
      expect(createHook).toContain('"updatedAt": ((_value) => (now()))(_input["updatedAt"])');
      expect(manifest.schema?.typeHook?.update?.expr).toContain('_input["updatedAt"]');
      expect(manifest.schema?.typeValidate).toBeUndefined();
    });

    test("aggregates nested field hooks and validators into table-level scripts", () => {
      const snapshotType = createTestSnapshotType("User", {
        fields: {
          id: { type: "uuid", required: true },
          profile: {
            type: "nested",
            required: true,
            fields: {
              displayName: {
                type: "string",
                required: true,
                validate: [
                  {
                    script: { expr: "((_value ?? '').length > 0)" },
                    errorMessage: "Display name is required",
                  },
                ],
                hooks: {
                  create: { expr: "(_value ?? '').trim()" },
                  update: { expr: "(_value ?? '').trim()" },
                },
              },
              contact: {
                type: "nested",
                required: true,
                fields: {
                  email: {
                    type: "string",
                    required: true,
                    validate: [
                      {
                        script: { expr: "((_value ?? '').includes('@'))" },
                        errorMessage: "Email must contain @",
                      },
                    ],
                    hooks: {
                      create: { expr: "(_value ?? '').toLowerCase()" },
                    },
                  },
                },
              },
            },
          },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);
      const profileField = manifest.schema?.fields?.profile;
      const displayNameField = profileField?.fields?.displayName;
      const emailField = profileField?.fields?.contact?.fields?.email;

      expect(displayNameField?.optionalOnCreate).toBe(true);
      expect(displayNameField?.hooks).toBeUndefined();
      expect(displayNameField?.validate ?? []).toHaveLength(0);
      expect(emailField?.optionalOnCreate).toBe(true);
      expect(emailField?.hooks).toBeUndefined();
      expect(emailField?.validate ?? []).toHaveLength(0);

      // Hooks are aggregated into a table-level script that reconstructs nested
      // objects so unhooked siblings are preserved.
      const hookExpr = manifest.schema?.typeHook?.create?.expr ?? "";
      expect(hookExpr).toContain('Object.assign({}, _input["profile"], {');
      expect(hookExpr).toContain("(_value ?? '').trim()");
      expect(hookExpr).toContain('(_input["profile"] || {})["displayName"]');
      expect(hookExpr).toContain('Object.assign({}, (_input["profile"] || {})["contact"], {');
      expect(hookExpr).toContain("(_value ?? '').toLowerCase()");

      // Validators are aggregated into a table-level validate script using ?? chain.
      const validateExpr = manifest.schema?.typeValidate?.create?.expr ?? "";
      expect(validateExpr).toContain('__errs["profile" + ".displayName"]');
      expect(validateExpr).toContain("((_value ?? '').length > 0)");
      expect(validateExpr).toContain('if (typeof __r === "string")');
      expect(validateExpr).toContain('__errs["profile" + ".contact" + ".email"]');
      expect(manifest.schema?.typeValidate?.update?.expr).toBe(validateExpr);
    });

    test("table-level create hook does not make required fields optionalOnCreate", () => {
      const snapshotType = createTestSnapshotType("Customer", {
        fields: {
          id: { type: "uuid", required: true },
          name: { type: "string", required: true },
          fullAddress: { type: "string", required: true },
          phone: { type: "string", required: false },
        },
        typeHookExpr: {
          create:
            '((_input, _oldRecord, _invoker, _now) => ({ fullAddress: "computed" }))(_input, null, _invoker, _now)',
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);
      expect(manifest.schema?.fields?.name?.optionalOnCreate).toBeUndefined();
      expect(manifest.schema?.fields?.fullAddress?.optionalOnCreate).toBeUndefined();
      expect(manifest.schema?.fields?.phone?.optionalOnCreate).toBeUndefined();
    });

    test("handles serial configuration", () => {
      const snapshotType = createTestSnapshotType("Order", {
        fields: {
          id: { type: "uuid", required: true },
          orderNumber: {
            type: "string",
            required: true,
            serial: {
              start: 1000,
              maxValue: 9999,
              format: "ORD-%04d",
            },
          },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);

      expect(manifest.schema?.fields?.orderNumber?.serial?.start).toBe(1000n);
      expect(manifest.schema?.fields?.orderNumber?.serial?.maxValue).toBe(9999n);
      expect(manifest.schema?.fields?.orderNumber?.serial?.format).toBe("ORD-%04d");
    });

    test("sets gapless on the serial only when the snapshot has it", () => {
      const snapshotType = createTestSnapshotType("Invoice", {
        fields: {
          id: { type: "uuid", required: true },
          number: { type: "integer", required: true, serial: { start: 1, gapless: true } },
          sequence: { type: "integer", required: true, serial: { start: 1 } },
        },
      });

      const fields = generateTailorDBTypeManifestFromSnapshot(snapshotType).schema?.fields;

      expect(fields?.number?.serial?.gapless).toBe(true);
      expect(fields?.sequence?.serial?.gapless).toBeUndefined();
    });

    test("converts serial in nested fields to bigint", () => {
      const snapshotType = createTestSnapshotType("Order", {
        fields: {
          id: { type: "uuid", required: true },
          detail: {
            type: "nested",
            required: true,
            fields: {
              lineNumber: {
                type: "string",
                required: true,
                serial: {
                  start: 1000,
                  maxValue: 9999,
                  format: "LINE-%04d",
                },
              },
            },
          },
        },
      });

      const manifest = generateTailorDBTypeManifestFromSnapshot(snapshotType);
      const serial = manifest.schema?.fields?.detail?.fields?.lineNumber?.serial;

      // Nested serial values must be bigint (not number) so that the deploy
      // comparison matches the proto-typed remote schema. A number here would
      // produce a spurious "update" on every deploy.
      expect(serial?.start).toBe(1000n);
      expect(serial?.maxValue).toBe(9999n);
      expect(serial?.format).toBe("LINE-%04d");
    });
  });

  describe("generateAllTypeManifestsFromSnapshot", () => {
    test("generates manifests for all tables in snapshot", () => {
      const snapshot = createTestSnapshot({
        User: createTestSnapshotType("User"),
        Post: createTestSnapshotType("Post"),
        Comment: createTestSnapshotType("Comment"),
      });

      const manifests = generateAllTypeManifestsFromSnapshot(snapshot);

      expect(manifests.size).toBe(3);
      expect(manifests.has("User")).toBe(true);
      expect(manifests.has("Post")).toBe(true);
      expect(manifests.has("Comment")).toBe(true);
    });

    test.each([
      {
        name: "applies executorUsedTables to enable publishRecordEvents",
        types: { User: {}, Post: {} },
        options: { executorUsedTables: new Set(["User"]) },
        expected: { User: true, Post: false },
      },
      {
        name: "applies manual publishEvents setting from snapshot",
        types: { User: { settings: { publishEvents: true } }, Post: {} },
        options: {},
        expected: { User: true, Post: false },
      },
      {
        name: "respects explicit publishEvents=false when no executor uses the type",
        types: { User: { settings: { publishEvents: false } }, Post: {} },
        options: {},
        expected: { User: false, Post: false },
      },
      {
        name: "combines manual setting and executor usage correctly",
        types: {
          User: { settings: { publishEvents: true } },
          Post: { settings: { publishEvents: false } },
          Comment: {},
        },
        options: { executorUsedTables: new Set(["Comment"]) },
        expected: { User: true, Post: false, Comment: true },
      },
      {
        name: "stays false when no manual setting and no executor subscribes",
        types: { User: {}, Post: {} },
        options: { executorUsedTables: new Set(["Other"]) },
        expected: { User: false, Post: false },
      },
    ])("$name", ({ types, options, expected }) => {
      const snapshot = createTestSnapshot(
        Object.fromEntries(
          Object.entries(types).map(([name, overrides]) => [
            name,
            createTestSnapshotType(name, overrides),
          ]),
        ),
      );

      const manifests = generateAllTypeManifestsFromSnapshot(snapshot, options);

      for (const [name, expectedValue] of Object.entries(expected)) {
        expect(manifests.get(name)?.schema?.settings?.publishRecordEvents).toBe(expectedValue);
      }
    });

    test("applies namespace gqlOperations to all tables", () => {
      const snapshot = createTestSnapshot({
        User: createTestSnapshotType("User"),
        Post: createTestSnapshotType("Post"),
      });

      const manifests = generateAllTypeManifestsFromSnapshot(snapshot, {
        namespaceGqlOperations: {
          create: false,
          update: true,
          delete: true,
          read: true,
        },
      });

      expect(manifests.get("User")?.schema?.settings?.disableGqlOperations?.create).toBe(true);
      expect(manifests.get("Post")?.schema?.settings?.disableGqlOperations?.create).toBe(true);
    });

    test("throws error when executor uses type with publishEvents=false", () => {
      const snapshot = createTestSnapshot({
        User: createTestSnapshotType("User", {
          settings: { publishEvents: false },
        }),
      });

      expect(() =>
        generateAllTypeManifestsFromSnapshot(snapshot, {
          executorUsedTables: new Set(["User"]),
        }),
      ).toThrow(
        'TailorDB table "User" has "publishEvents: false", but executors with record triggers subscribe to it.',
      );
    });

    test("returns empty map for empty snapshot", () => {
      const snapshot = createTestSnapshot({});

      const manifests = generateAllTypeManifestsFromSnapshot(snapshot);

      expect(manifests.size).toBe(0);
    });
  });

  describe("compareSnapshotWithRemote", () => {
    test.each([
      {
        name: "identifies types to create",
        types: ["User", "Post"],
        existing: ["User"],
        creates: ["Post"],
        updates: ["User"],
        deletes: [],
      },
      {
        name: "identifies types to update",
        types: ["User", "Post"],
        existing: ["User", "Post"],
        creates: [],
        updates: ["User", "Post"],
        deletes: [],
      },
      {
        name: "identifies types to delete",
        types: ["User"],
        existing: ["User", "Post", "Comment"],
        creates: [],
        updates: ["User"],
        deletes: ["Post", "Comment"],
      },
      {
        name: "handles empty snapshot",
        types: [],
        existing: ["User", "Post"],
        creates: [],
        updates: [],
        deletes: ["User", "Post"],
      },
      {
        name: "handles empty remote",
        types: ["User", "Post"],
        existing: [],
        creates: ["User", "Post"],
        updates: [],
        deletes: [],
      },
    ])("$name", ({ types, existing, creates, updates, deletes }) => {
      const snapshot = createTestSnapshot(
        Object.fromEntries(types.map((name) => [name, createTestSnapshotType(name)])),
      );
      const existingTypes = new Set(existing);

      const comparison = compareSnapshotWithRemote(snapshot, existingTypes);

      expect(comparison.creates.toSorted()).toEqual([...creates].toSorted());
      expect(comparison.updates.toSorted()).toEqual([...updates].toSorted());
      expect(comparison.deletes.toSorted()).toEqual([...deletes].toSorted());
    });
  });
});
