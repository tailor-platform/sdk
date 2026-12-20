import { assertType, describe, expectTypeOf, expect, test } from "vitest";
import { t } from "#/configure/types/index";
import { db, type TailorAnyDBField, type TailorAnyDBType, type TailorDBType } from "./schema";
import type { FieldOptions, FieldValidateInput } from "#/configure/types/field.types";
import type { TailorPrincipal } from "#/runtime/types";
import type { output, TypeLevelError } from "#/types/helpers";
import type { Hook } from "./types";

describe("TailorDBField enum field tests", () => {
  test("set enum field by passing string", () => {
    const enumField = db.enum(["active", "inactive", "pending"]);
    expectTypeOf<output<typeof enumField>>().toEqualTypeOf<"active" | "inactive" | "pending">();
    expect(enumField.metadata.allowedValues).toEqual([
      { value: "active", description: "" },
      { value: "inactive", description: "" },
      { value: "pending", description: "" },
    ]);
  });

  test("set enum field by passing object", () => {
    const enumField = db.enum([
      { value: "small", description: "Small size" },
      { value: "medium" },
      { value: "large", description: "Large size" },
    ]);
    expectTypeOf<output<typeof enumField>>().toEqualTypeOf<"small" | "medium" | "large">();
    expect(enumField.metadata.allowedValues).toEqual([
      { value: "small", description: "Small size" },
      { value: "medium", description: "" },
      { value: "large", description: "Large size" },
    ]);
  });

  test("set enum field by mixing string and object", () => {
    const enumField = db.enum(["red", { value: "green", description: "Green color" }, "blue"]);
    expectTypeOf<output<typeof enumField>>().toEqualTypeOf<"red" | "green" | "blue">();
    expect(enumField.metadata.allowedValues).toEqual([
      { value: "red", description: "" },
      { value: "green", description: "Green color" },
      { value: "blue", description: "" },
    ]);
  });

  test("setting enum without values causes type error", () => {
    // @ts-expect-error AllowedValues requires at least one value
    assertType(db.enum([]));
    // @ts-expect-error AllowedValues requires at least one value
    assertType(db.enum([], { optional: true }));
  });

  test("optional enum() works correctly", () => {
    const _optionalEnumType = db.table("Test", {
      priority: db.enum(["high", "medium", "low"], { optional: true }),
    });
    expectTypeOf<output<typeof _optionalEnumType>>().toEqualTypeOf<{
      id: string;
      priority?: "high" | "medium" | "low" | null;
    }>();
  });

  test("accepts as const readonly array", () => {
    const STATUSES = ["active", "inactive", "pending"] as const;
    const enumField = db.enum(STATUSES);
    expectTypeOf<output<typeof enumField>>().toEqualTypeOf<"active" | "inactive" | "pending">();
    expect(enumField.metadata.allowedValues).toEqual([
      { value: "active", description: "" },
      { value: "inactive", description: "" },
      { value: "pending", description: "" },
    ]);
  });

  test("enum array works correctly", () => {
    const _enumArrayType = db.table("Test", {
      categories: db.enum(["a", "b", "c"], { array: true }),
    });
    expectTypeOf<output<typeof _enumArrayType>>().toEqualTypeOf<{
      id: string;
      categories: ("a" | "b" | "c")[];
    }>();
  });
});

describe("TailorDBField RelationConfig option field tests", () => {
  const User = db.table("User", {
    name: db.string(),
    email: db.string(),
  });

  const Customer = db.table("Customer", {
    name: db.string(),
  });

  test("when toward.as is omitted, undefined is stored (inflection is executed at parser layer)", () => {
    const userField = db.uuid().relation({
      type: "oneToOne",
      toward: {
        table: User,
        key: "id",
      },
    });

    // Raw relation config is stored, processing happens in parser layer
    expect(userField.rawRelation!.toward.table).toEqual("User");
    expect(userField.rawRelation!.toward.as).toBeUndefined();
    expect(userField.rawRelation!.toward.key).toEqual("id");
    expect(userField.rawRelation!.backward).toBeUndefined();
  });

  test("the deprecated toward.type spelling still resolves to the same table", () => {
    const userField = db.uuid().relation({
      type: "oneToOne",
      toward: {
        // oxlint-disable-next-line typescript/no-deprecated -- Verify the documented compatibility spelling.
        type: User,
        key: "id",
      },
    });

    expect(userField.rawRelation!.toward.table).toEqual("User");
    expect(userField.rawRelation!.toward.key).toEqual("id");
  });

  test("behavior when toward.as, toward.key, and backward are all explicitly specified", () => {
    const managerField = db.uuid().relation({
      type: "oneToOne",
      toward: {
        table: User,
        as: "manager",
        key: "email",
      },
      backward: "subordinates",
    });

    // Raw relation config is stored
    expect(managerField.rawRelation!.toward.table).toEqual("User");
    expect(managerField.rawRelation!.toward.as).toEqual("manager");
    expect(managerField.rawRelation!.toward.key).toEqual("email");
    expect(managerField.rawRelation!.backward).toEqual("subordinates");
  });

  test("behavior when only toward.as is explicitly specified", () => {
    const userField = db.uuid().relation({
      type: "oneToOne",
      toward: {
        table: User,
        as: "owner",
      },
    });

    // Raw relation config is stored
    expect(userField.rawRelation!.toward.table).toEqual("User");
    expect(userField.rawRelation!.toward.as).toEqual("owner");
    expect(userField.rawRelation!.toward.key).toBeUndefined();
    expect(userField.rawRelation!.backward).toBeUndefined();
  });

  test("specifying non-existent field name for toward.key causes type error", () => {
    assertType(
      // @ts-ignore 'nonExisting' does not exist on type 'Customer'
      // NOTE: This is required for tsc/tsgo compatibility.
      // tsc and tsgo (TypeScript v7) report the same type error on different nodes.
      // Because tsgo does not report an error on this specific line,
      // using @ts-expect-error would fail under tsgo.
      // Therefore, @ts-ignore is used to suppress the error in both cases.
      db.uuid().relation({
        type: "oneToOne",
        toward: {
          // @ts-ignore Suppress tsgo error for tsc/tsgo compatibility.
          // tsgo (TypeScript v7) reports an error here, while tsc reports it elsewhere.
          table: Customer,
          key: "nonExisting",
        },
      }),
    );
  });

  test("behavior when only backward is explicitly specified", () => {
    const userField = db.uuid().relation({
      type: "oneToOne",
      toward: {
        table: User,
      },
      backward: "relatedItems",
    });

    // Raw relation config is stored
    expect(userField.rawRelation!.toward.table).toEqual("User");
    expect(userField.rawRelation!.toward.as).toBeUndefined();
    expect(userField.rawRelation!.toward.key).toBeUndefined();
    expect(userField.rawRelation!.backward).toEqual("relatedItems");
  });
});

describe("TailorDBField modifier chain tests", () => {
  test("index() modifier does not affect type", () => {
    const _indexType = db.table("Test", {
      email: db.string().index(),
    });
    expectTypeOf<output<typeof _indexType>>().toEqualTypeOf<{
      id: string;
      email: string;
    }>();
  });

  test("unique() modifier does not affect type", () => {
    const _uniqueType = db.table("Test", {
      username: db.string().unique(),
    });
    expectTypeOf<output<typeof _uniqueType>>().toEqualTypeOf<{
      id: string;
      username: string;
    }>();
  });
});

describe("TailorDBField type error message tests", () => {
  test("invalid field modifiers expose type-level error messages", () => {
    const dbField = db.string();
    expectTypeOf(dbField.typeName).toEqualTypeOf<
      TypeLevelError<"typeName cannot be used on TailorDB fields">
    >();

    const erasedDBField: TailorAnyDBField = db.string();
    // @ts-expect-error typeName cannot be used on TailorDB fields
    erasedDBField.typeName("InvalidTypeName");

    const described = db.string().description("Name");
    expectTypeOf(described.description).toEqualTypeOf<
      TypeLevelError<".description() has already been set">
    >();

    const _userType = db.table("User", {
      name: db.string(),
    });
    const related = db.uuid().relation({
      type: "oneToOne",
      toward: { table: _userType },
    });
    expectTypeOf(related.relation).toEqualTypeOf<
      TypeLevelError<".relation() has already been set">
    >();

    const indexed = db.string().index();
    expectTypeOf(indexed.index).toEqualTypeOf<TypeLevelError<".index() has already been set">>();

    const arrayString = db.string({ array: true });
    expectTypeOf(arrayString.index).toEqualTypeOf<
      TypeLevelError<"index cannot be set on array fields">
    >();

    const unique = db.string().unique();
    expectTypeOf(unique.unique).toEqualTypeOf<TypeLevelError<".unique() has already been set">>();

    const uniqueArray = db.string({ array: true });
    expectTypeOf(uniqueArray.unique).toEqualTypeOf<
      TypeLevelError<"unique cannot be set on array fields">
    >();

    const vector = db.string().vector();
    expectTypeOf(vector.vector).toEqualTypeOf<TypeLevelError<".vector() has already been set">>();

    const nonString = db.int();
    expectTypeOf(nonString.vector).toEqualTypeOf<
      TypeLevelError<"vector can only be set on non-array string fields">
    >();

    const hooked = db.string().hooks({ create: () => "created" });
    expectTypeOf(hooked.hooks).toEqualTypeOf<TypeLevelError<".hooks() has already been set">>();
    expectTypeOf(hooked.serial).toEqualTypeOf<TypeLevelError<"serial cannot be set after hooks">>();

    const emptyHooked = db.string().hooks({});
    expectTypeOf(emptyHooked.hooks).toEqualTypeOf<
      TypeLevelError<".hooks() has already been set">
    >();

    const nested = db.object({ name: db.string() });
    expectTypeOf(nested.hooks).toEqualTypeOf<
      TypeLevelError<"hooks cannot be set on nested type fields">
    >();
    expectTypeOf(nested.index).toEqualTypeOf<
      TypeLevelError<"index cannot be set on nested type fields">
    >();
    expectTypeOf(nested.unique).toEqualTypeOf<
      TypeLevelError<"unique cannot be set on nested type fields">
    >();

    const nestedArray = db.object({ name: db.string() }, { array: true });
    expectTypeOf(nestedArray.index).toEqualTypeOf<
      TypeLevelError<"index cannot be set on array fields">
    >();
    expectTypeOf(nestedArray.unique).toEqualTypeOf<
      TypeLevelError<"unique cannot be set on array fields">
    >();

    const validated = db.string().validate(() => undefined);
    expectTypeOf(validated.validate).toEqualTypeOf<
      TypeLevelError<".validate() has already been set">
    >();

    const serial = db.string().serial({ start: 0 });
    expectTypeOf(serial.serial).toEqualTypeOf<TypeLevelError<".serial() has already been set">>();
    expectTypeOf(serial.hooks).toEqualTypeOf<TypeLevelError<"hooks cannot be set after serial">>();

    const nonSerial = db.bool();
    expectTypeOf(nonSerial.serial).toEqualTypeOf<
      TypeLevelError<"serial can only be set on non-array integer or string fields">
    >();

    expectTypeOf(db.string({ optional: true }).serial).toEqualTypeOf<
      TypeLevelError<"serial can only be set on non-array integer or string fields">
    >();

    const defaulted = db.string().default("hello");
    expectTypeOf(defaulted.default).toEqualTypeOf<
      TypeLevelError<".default() has already been set">
    >();

    expectTypeOf(db.object({ x: db.string() }).default).toEqualTypeOf<
      TypeLevelError<"default cannot be set on nested type fields">
    >();

    expectTypeOf(db.string().serial({ start: 0 }).default).toEqualTypeOf<
      TypeLevelError<"default cannot be set on serial fields">
    >();

    expectTypeOf(db.string({ optional: true }).default).toEqualTypeOf<
      TypeLevelError<"default cannot be set on optional fields">
    >();

    expectTypeOf(db.string().default("hello").serial).toEqualTypeOf<
      TypeLevelError<"serial cannot be set on fields with a default">
    >();
    expectTypeOf(db.int().default(1).serial).toEqualTypeOf<
      TypeLevelError<"serial cannot be set on fields with a default">
    >();
  });

  test("field types stay assignable when a module helper erases fields via an unresolved generic", () => {
    // Reading a generic's shape via `ReturnType<typeof genericFn>` with no type
    // args resolves the generic to its constraint, which widens `array` from a
    // literal to `boolean` and erases field metadata to `any` inside pickFields/clone.
    function withCustomFields<
      const F extends Record<string, TailorAnyDBField> = Record<string, never>,
    >(fields?: F) {
      return db.table("WithCustomFields", {
        tags: db.string({ array: true }).description("array field to catch array-widening bugs"),
        ...(fields ?? ({} as F)),
      });
    }

    const concrete = withCustomFields({ name: db.string() });

    expectTypeOf(concrete.fields.tags).toEqualTypeOf(withCustomFields().fields.tags);
    expectTypeOf(concrete.fields.name).not.toBeAny();
  });
});

describe("TailorDBType type error message tests", () => {
  test("duplicate type modifiers expose type-level error messages", () => {
    const hooked = db.table("HookedUser", { name: db.string() }).hooks({
      create: ({ input }) => ({ name: input.name }),
    });
    expectTypeOf<Parameters<typeof hooked.hooks>[0]>().toEqualTypeOf<
      TypeLevelError<".hooks() has already been set">
    >();
    expect(() => {
      // @ts-expect-error hooks() cannot be called after hooks() has already been called
      hooked.hooks({ update: ({ input }) => ({ name: input.name }) });
    }).toThrow(".hooks() has already been set");

    const validated = db
      .table("ValidatedUser", { name: db.string() })
      .validate(({ newRecord }, issues) => {
        if (!(newRecord.name.length > 0)) issues("name", "must not be empty");
      });
    expectTypeOf<Parameters<typeof validated.validate>[0]>().toEqualTypeOf<
      TypeLevelError<".validate() has already been set">
    >();
    expect(() => {
      // @ts-expect-error validate() cannot be called after validate() has already been called
      validated.validate(({ newRecord }, issues) => {
        if (!(newRecord.name.length > 1)) issues("name", "too short");
      });
    }).toThrow(".validate() has already been set");

    const featured = db.table("FeaturedUser", { name: db.string() }).features({
      aggregation: true,
    });
    expectTypeOf<Parameters<typeof featured.features>[0]>().toEqualTypeOf<
      TypeLevelError<".features() has already been set">
    >();
    expect(() => {
      // @ts-expect-error features() cannot be called after features() has already been called
      featured.features({ bulkUpsert: true });
    }).toThrow(".features() has already been set");

    const indexed = db.table("IndexedUser", { name: db.string() }).indexes({
      fields: ["id", "name"],
    });
    expectTypeOf<Parameters<typeof indexed.indexes>>().toEqualTypeOf<
      [
        TypeLevelError<".indexes() has already been set">,
        ...TypeLevelError<".indexes() has already been set">[],
      ]
    >();
    expectTypeOf<Parameters<typeof indexed.indexes>[0]>().toEqualTypeOf<
      TypeLevelError<".indexes() has already been set">
    >();
    expectTypeOf<Parameters<typeof indexed.indexes>[1]>().toEqualTypeOf<
      TypeLevelError<".indexes() has already been set">
    >();
    expect(() => {
      // @ts-expect-error indexes() cannot be called after indexes() has already been called
      indexed.indexes({ fields: ["id", "name"] });
    }).toThrow(".indexes() has already been set");

    const permitted = db.table("PermittedUser", { name: db.string() }).permission({
      create: [],
      read: [],
      update: [],
      delete: [],
    });
    expectTypeOf<Parameters<typeof permitted.permission>[0]>().toEqualTypeOf<
      TypeLevelError<".permission() has already been set">
    >();
    const duplicatePermission = {
      create: [],
      read: [],
      update: [],
      delete: [],
    };
    expect(() => {
      // @ts-expect-error permission() cannot be called after permission() has already been called
      permitted.permission(duplicatePermission);
    }).toThrow(".permission() has already been set");

    const gqlPermitted = db.table("GqlPermittedUser", { name: db.string() }).gqlPermission([]);
    expectTypeOf<Parameters<typeof gqlPermitted.gqlPermission>[0]>().toEqualTypeOf<
      TypeLevelError<".gqlPermission() has already been set">
    >();
    expect(() => {
      // @ts-expect-error gqlPermission() cannot be called after gqlPermission() has already been called
      gqlPermitted.gqlPermission([]);
    }).toThrow(".gqlPermission() has already been set");

    const withFiles = db.table("UserWithFiles", { name: db.string() }).files({
      avatar: "profile image",
    });
    expectTypeOf<Parameters<typeof withFiles.files>[0]>().toEqualTypeOf<
      TypeLevelError<".files() has already been set">
    >();
    expect(() => {
      // @ts-expect-error files() cannot be called after files() has already been called
      withFiles.files({ document: "user document" });
    }).toThrow(".files() has already been set");

    const described = db.table("DescribedUser", { name: db.string() }).description("first");
    expectTypeOf<Parameters<typeof described.description>[0]>().toEqualTypeOf<
      TypeLevelError<".description() has already been set">
    >();
    expect(() => {
      // @ts-expect-error description() cannot be called after description() has already been called
      described.description("second");
    }).toThrow(".description() has already been set");

    const describedInTypeCall = db.table("DescribedInTypeCallUser", "first", {
      name: db.string(),
    });
    expectTypeOf<Parameters<typeof describedInTypeCall.description>[0]>().toEqualTypeOf<
      TypeLevelError<".description() has already been set">
    >();
    expect(() => {
      // @ts-expect-error description() cannot be called after the type description has already been set
      describedInTypeCall.description("second");
    }).toThrow(".description() has already been set");

    const describedAfterHooks = db
      .table("DescribedAfterHooksUser", { name: db.string() })
      .hooks({ create: ({ input }) => ({ name: input.name }) })
      .description("user with hooks");
    expectTypeOf<Parameters<typeof describedAfterHooks.hooks>[0]>().toEqualTypeOf<
      TypeLevelError<".hooks() has already been set">
    >();
  });

  test("type modifiers preserve conditional reassignment compatibility", () => {
    function getFiles(): Record<string, string> | undefined {
      return { avatar: "profile image" };
    }

    let conditional = db.table("ConditionallyFileUser", { name: db.string() });
    const files = getFiles();

    if (files) {
      conditional = conditional.files(files);
    }

    expect(conditional.metadata.files).toEqual({ avatar: "profile image" });
  });

  test("duplicate type modifiers throw after type state is erased", () => {
    const alias = db.table("RuntimeAliasFilesUser", { name: db.string() });
    alias.files({ avatar: "profile image" });
    expect(() => {
      alias.files({ document: "user document" });
    }).toThrow(".files() has already been set");

    const erased: TailorDBType = db
      .table("RuntimeErasedFilesUser", { name: db.string() })
      .files({ avatar: "profile image" });
    expect(() => {
      erased.files({ document: "user document" });
    }).toThrow(".files() has already been set");
  });

  test("failed duplicate-guarded calls can be retried", () => {
    const retryable = db.table("RetryableUser", { name: db.string() });

    expect(() => retryable.replication(null as never)).toThrow(TypeError);
    expect(() => retryable.replication({})).not.toThrow();
    expect(() => retryable.replication({})).toThrow(".replication() has already been set");
  });
});

describe("TailorDBField relation modifier tests", () => {
  test("relation does not create reference type", () => {
    const _userType = db.table("User", {
      name: db.string(),
    });
    const _postType = db.table("Post", {
      title: db.string(),
      authorId: db.uuid().relation({
        type: "oneToOne",
        toward: { table: _userType, as: "author" },
        backward: "author",
      }),
    });
    expectTypeOf<output<typeof _postType>>().toEqualTypeOf<{
      id: string;
      title: string;
      authorId: string;
    }>();
  });

  test("only one-to-one relation types mark the field unique", () => {
    const user = db.table("User", { name: db.string() });
    type AlreadyUnique = TypeLevelError<".unique() has already been set">;

    expectTypeOf(
      db.uuid().relation({ type: "1-1", toward: { table: user } }).unique,
    ).toEqualTypeOf<AlreadyUnique>();
    expectTypeOf(
      db.uuid().relation({ type: "oneToOne", toward: { table: user } }).unique,
    ).toEqualTypeOf<AlreadyUnique>();
    expectTypeOf(
      db.uuid().relation({ type: "1-1", toward: { table: "self" } }).unique,
    ).toEqualTypeOf<AlreadyUnique>();
    expectTypeOf(
      db.uuid().relation({ type: "oneToOne", toward: { table: "self" } }).unique,
    ).toEqualTypeOf<AlreadyUnique>();

    expectTypeOf(
      db.uuid().relation({ type: "n-1", toward: { table: "self" } }).unique,
    ).not.toEqualTypeOf<AlreadyUnique>();
    expectTypeOf(
      db.uuid().relation({ type: "manyToOne", toward: { table: "self" } }).unique,
    ).not.toEqualTypeOf<AlreadyUnique>();
    expectTypeOf(
      db.uuid().relation({ type: "N-1", toward: { table: "self" } }).unique,
    ).not.toEqualTypeOf<AlreadyUnique>();
    expectTypeOf(
      db.uuid().relation({ type: "keyOnly", toward: { table: "self" } }).unique,
    ).not.toEqualTypeOf<AlreadyUnique>();
  });
});

describe("TailorDBField hooks modifier tests", () => {
  test("hooks modifier does not affect output type", () => {
    const _hookType = db.table("Test", {
      name: db.string().hooks({
        create: () => "created",
        update: () => "updated",
      }),
    });
    expectTypeOf<output<typeof _hookType>>().toEqualTypeOf<{
      id: string;
      name: string;
    }>();
  });

  test("hooks modifier on string field receives string", () => {
    const _hooks = db.string().hooks;
    expectTypeOf<Parameters<typeof _hooks>[0]>().toEqualTypeOf<Hook<string>>();
  });

  test("hooks modifier on optional field receives null", () => {
    const _hooks = db.string({ optional: true }).hooks;
    expectTypeOf<Parameters<typeof _hooks>[0]>().toEqualTypeOf<Hook<string | null>>();
  });

  test("create hook args omit oldValue, update hook args include it", () => {
    db.string().hooks({
      create: (args) => {
        expectTypeOf(args).toEqualTypeOf<{
          input: string | null | undefined;
          invoker: TailorPrincipal | null;
          now: Date;
        }>();
        return args.input ?? "default";
      },
      update: (args) => {
        expectTypeOf(args).toEqualTypeOf<{
          input: string | null | undefined;
          oldValue: string;
          invoker: TailorPrincipal | null;
          now: Date;
        }>();
        return args.oldValue;
      },
    });
  });

  test("create hook allows nullable return when default is set", () => {
    assertType(
      db
        .string()
        .default("fallback")
        .hooks({
          create: ({ input }) => input?.trim(),
        }),
    );
  });
});

describe("TailorDBField validate modifier tests", () => {
  test("validate modifier does not affect type", () => {
    const _validateType = db.table("Test", {
      email: db.string().validate(() => undefined),
    });
    expectTypeOf<output<typeof _validateType>>().toEqualTypeOf<{
      id: string;
      email: string;
    }>();
  });

  test("validate modifier can receive function returning error message", () => {
    const _validateType = db.table("Test", {
      email: db
        .string()
        .validate(({ value }) => (!value.includes("@") ? "Email must contain @" : undefined)),
    });
    expectTypeOf<output<typeof _validateType>>().toEqualTypeOf<{
      id: string;
      email: string;
    }>();

    const fieldMetadata = _validateType.fields.email.metadata;
    expect(fieldMetadata.validate).toBeDefined();
    expect(fieldMetadata.validate).toHaveLength(1);
  });

  test("validate modifier can receive multiple validators", () => {
    const _validateType = db.table("Test", {
      password: db.string().validate(
        ({ value }) => (value.length < 8 ? "Password must be at least 8 characters" : undefined),
        ({ value }) =>
          !/[A-Z]/.test(value) ? "Password must contain uppercase letter" : undefined,
      ),
    });

    const fieldMetadata = _validateType.fields.password.metadata;
    expect(fieldMetadata.validate).toHaveLength(2);
  });

  test("validate modifier on string field receives string", () => {
    const _validate = db.string().validate;
    expectTypeOf<Parameters<typeof _validate>[1]>().toEqualTypeOf<FieldValidateInput<string>>();
  });

  test("validate modifier on optional field receives null", () => {
    const _validate = db.string({ optional: true }).validate;
    expectTypeOf<Parameters<typeof _validate>[1]>().toEqualTypeOf<
      FieldValidateInput<string | null>
    >();
  });
});

describe("TailorDBField vector modifier tests", () => {
  test("vector modifier can only be used on string field", () => {
    const _vector = db.string().vector();
    expectTypeOf<output<typeof _vector>>().toEqualTypeOf<string>();
    expect(_vector.metadata.vector).toBe(true);

    // @ts-expect-error vector() can only be called on string fields
    db.int().vector();
    // @ts-expect-error vector() cannot be called on array fields
    db.string({ array: true }).vector();
  });
});

describe("TailorDBField serial modifier tests", () => {
  test("serial modifier can only be used on string and int fields", () => {
    const _stringSerial = db.string().serial({ start: 0 });
    expectTypeOf<output<typeof _stringSerial>>().toEqualTypeOf<string>();
    expect(_stringSerial.metadata.serial).toEqual({ start: 0 });

    const _intSerial = db.int().serial({ start: 100 });
    expectTypeOf<output<typeof _intSerial>>().toEqualTypeOf<number>();
    expect(_intSerial.metadata.serial).toEqual({ start: 100 });

    // @ts-expect-error serial() can only be called on string or integer fields
    db.bool().serial({ start: 0 });
    // @ts-expect-error serial() cannot be called on array fields
    db.string({ array: true }).serial({ start: 0 });
  });
});

describe("TailorDBType withTimestamps option tests", () => {
  test("withTimestamps: true adds timestamp fields", () => {
    const _timestampType = db.table("TestWithTimestamp", {
      name: db.string(),
      ...db.fields.timestamps(),
    });
    expectTypeOf<output<typeof _timestampType>>().toEqualTypeOf<{
      id: string;
      name: string;
      createdAt: string | Date;
      updatedAt: string | Date;
    }>();
  });

  test("createdAt uses default('now') without hooks", () => {
    const { createdAt } = db.fields.timestamps();
    expect(createdAt.metadata.default).toBe("now");
    expect(createdAt.metadata.hooks).toBeUndefined();
  });

  test("updatedAt uses default('now') for create", () => {
    const { updatedAt } = db.fields.timestamps();
    expect(updatedAt.metadata.default).toBe("now");
    expect(updatedAt.metadata.hooks?.create).toBeUndefined();
  });

  test("updatedAt update hook respects a user-specified value", () => {
    const { updatedAt } = db.fields.timestamps();
    const updateHook = updatedAt.metadata.hooks?.update;
    expect(updateHook).toBeDefined();

    const specified = new Date("2025-02-10T09:00:00Z");
    const now = new Date("2025-06-01T12:00:00Z");
    const result = updateHook!({
      input: specified,
      oldValue: new Date("2025-01-01T00:00:00Z"),
      invoker: null,
      now,
    });
    expect(result).toBe(specified);
  });

  test("updatedAt update hook falls back to now when no value is given", () => {
    const { updatedAt } = db.fields.timestamps();
    const updateHook = updatedAt.metadata.hooks?.update;
    expect(updateHook).toBeDefined();

    const now = new Date("2025-06-01T12:00:00Z");
    const result = updateHook!({
      input: null,
      oldValue: new Date("2025-01-01T00:00:00Z"),
      invoker: null,
      now,
    });
    expect(result).toBe(now);
  });
});

describe("TailorDBType composite type tests", () => {
  test("type with multiple fields works correctly", () => {
    const _complexType = db.table("User", {
      name: db.string(),
      email: db.string(),
      age: db.int({ optional: true }),
      isActive: db.bool(),
      tags: db.string({ array: true }),
      role: db.enum(["admin", "user", "guest"]),
      score: db.float(),
      birthDate: db.date(),
      lastLogin: db.datetime({ optional: true }),
      closingTime: db.time(),
    });
    expectTypeOf<output<typeof _complexType>>().toMatchObjectType<{
      id: string;
      name: string;
      email: string;
      age?: number | null;
      isActive: boolean;
      tags: string[];
      role: "admin" | "user" | "guest";
      score: number;
      birthDate: string;
      lastLogin?: string | Date | null;
      closingTime: string;
    }>();
  });
});

describe("TailorDBType edge case tests", () => {
  test("type with single field works correctly", () => {
    const _singleFieldType = db.table("Simple", {
      value: db.string(),
    });
    expectTypeOf<output<typeof _singleFieldType>>().toEqualTypeOf<{
      id: string;
      value: string;
    }>();
  });

  test("type with all optional fields works correctly", () => {
    const _allOptionalType = db.table("Optional", {
      a: db.string({ optional: true }),
      b: db.int({ optional: true }),
      c: db.bool({ optional: true }),
    });
    expectTypeOf<output<typeof _allOptionalType>>().toEqualTypeOf<{
      id: string;
      a?: string | null;
      b?: number | null;
      c?: boolean | null;
    }>();
  });

  test("type with all array fields works correctly", () => {
    const _allArrayType = db.table("Array", {
      strings: db.string({ array: true }),
      numbers: db.int({ array: true }),
      booleans: db.bool({ array: true }),
    });
    expectTypeOf<output<typeof _allArrayType>>().toEqualTypeOf<{
      id: string;
      strings: string[];
      numbers: number[];
      booleans: boolean[];
    }>();
  });
});

describe("TailorDBType type consistency tests", () => {
  test("same definition generates same type", () => {
    const _type1 = db.table("Same", {
      name: db.string(),
      age: db.int(),
    });
    const _type2 = db.table("Same", {
      name: db.string(),
      age: db.int(),
    });
    expectTypeOf<output<typeof _type1>>().toEqualTypeOf<output<typeof _type2>>();
  });

  test("id field is automatically added", () => {
    const _typeWithoutId = db.table("Test", {
      name: db.string(),
    });
    expectTypeOf<output<typeof _typeWithoutId>>().toEqualTypeOf<{
      id: string;
      name: string;
    }>();
  });

  test("a table with erased field names has only id in its output", () => {
    expectTypeOf<output<TailorAnyDBType>>().toEqualTypeOf<{ id: string }>();
    expectTypeOf<output<TailorDBType>>().toEqualTypeOf<{ id: string }>();
  });
});

describe("TailorDBType self relation tests", () => {
  test("when toward.table is self, rawRelation stores the config (processing happens in parser layer)", () => {
    const TestType = db.table("TestType", {
      name: db.string(),
      parentID: db.uuid().relation({
        type: "n-1",
        toward: { table: "self" },
        backward: "children",
      }),
      dependId: db.uuid().relation({
        type: "1-1",
        toward: { table: "self", as: "dependsOn" },
        backward: "dependedBy",
      }),
      keyID: db.uuid().relation({
        type: "keyOnly",
        toward: { table: "self" },
      }),
      // The deprecated toward.type spelling still resolves the same way.
      legacyParentID: db.uuid().relation({
        type: "n-1",
        toward: { type: "self" },
      }),
    });

    // Raw relation config is stored (reference was removed, only rawRelation exists)
    const parentRaw = TestType.fields.parentID.rawRelation!;
    expect(parentRaw.toward.table).toBe("self");
    expect(parentRaw.type).toBe("n-1");
    expect(parentRaw.backward).toBe("children");

    const dependRaw = TestType.fields.dependId.rawRelation!;
    expect(dependRaw.toward.table).toBe("self");
    expect(dependRaw.toward.as).toBe("dependsOn");
    expect(dependRaw.type).toBe("1-1");
    expect(dependRaw.backward).toBe("dependedBy");

    const keyRaw = TestType.fields.keyID.rawRelation!;
    expect(keyRaw.toward.table).toBe("self");
    expect(keyRaw.type).toBe("keyOnly");

    const legacyRaw = TestType.fields.legacyParentID.rawRelation!;
    expect(legacyRaw.toward.table).toBe("self");
  });

  test("when backward is not specified, undefined is stored in rawRelation (inflection happens in parser layer)", () => {
    const A = db.table("Node", {
      // Many-to-one (non-unique): backward is plural (nodes)
      parentID: db.uuid().relation({ type: "n-1", toward: { table: "self" } }),
      // One-to-one (unique): backward is singular (node)
      pairId: db.uuid().relation({ type: "1-1", toward: { table: "self" } }),
    });

    // rawRelation stores the config, backward is undefined when not specified
    expect(A.fields.parentID.rawRelation!.toward.table).toBe("self");
    expect(A.fields.parentID.rawRelation!.backward).toBeUndefined();
    expect(A.fields.pairId.rawRelation!.toward.table).toBe("self");
    expect(A.fields.pairId.rawRelation!.backward).toBeUndefined();
  });
});

describe("TailorDBType plural form tests", () => {
  test("when defining type with single name, pluralForm is not set in configure (inflection is executed at parser layer)", () => {
    const _userType = db.table("User", {
      name: db.string(),
    });

    expect(_userType.metadata.settings?.pluralForm).toBeUndefined();
  });

  test("when plural form is empty string, it is not set in configure (inflection is executed at parser layer)", () => {
    const _dataType = db.table(["Datum", ""], {
      value: db.string(),
    });

    expect(_dataType.metadata.settings?.pluralForm).toBeUndefined();
  });

  test("error when plural form is same as name (when explicitly specified in tuple format)", () => {
    expect(() => db.table(["Data", "Data"], {})).toThrow(
      "The name and the plural form must be different. name=Data",
    );
  });

  test.each([
    ["Child", "Children"],
    ["Device", "Device's"],
    ["Item", "100Items"],
    ["Data", "DataSet"],
  ])("plural form %s/%s can be set via tuple format", (name, pluralForm) => {
    const _type = db.table([name, pluralForm], {
      value: db.string(),
    });

    expect(_type.metadata.settings?.pluralForm).toBe(pluralForm);
  });

  test("all existing features work correctly with tuple format", () => {
    const _postType = db.table(["Post", "Posts"], {
      title: db.string(),
      content: db.string({ optional: true }),
      ...db.fields.timestamps(),
    });

    expectTypeOf<output<typeof _postType>>().toEqualTypeOf<{
      id: string;
      title: string;
      content?: string | null;
      createdAt: string | Date;
      updatedAt: string | Date;
    }>();

    expect(_postType.name).toBe("Post");
    expect(_postType.metadata.settings?.pluralForm).toBe("Posts");
  });
});

describe("TailorDBType hooks modifier tests", () => {
  test("hooks modifier does not affect output type", () => {
    const _hookType = db
      .table("Test", {
        name: db.string(),
      })
      .hooks({
        create: ({ input }) => ({ name: `${input.name}_created` }),
        update: ({ input }) => ({ name: `${input.name}_updated` }),
      });
    expectTypeOf<output<typeof _hookType>>().toEqualTypeOf<{
      id: string;
      name: string;
    }>();
  });

  test("type hook stores create/update functions in metadata", () => {
    const createFn = () => ({ name: "created" });
    const updateFn = () => ({ name: "updated" });
    const hookType = db.table("Test", { name: db.string() }).hooks({
      create: createFn,
      update: updateFn,
    });
    expect(hookType.metadata.typeHook?.create).toBe(createFn);
    expect(hookType.metadata.typeHook?.update).toBe(updateFn);
  });

  test("type hook return type excludes id", () => {
    assertType(
      db.table("Test", { name: db.string() }).hooks({
        // @ts-expect-error id cannot be returned from a table-level hook
        create: () => ({ id: "00000000-0000-0000-0000-000000000001" }),
      }),
    );
  });

  test("type create hook input: required fields are present, id and optional fields may be absent", () => {
    db.table("Test", { name: db.string(), age: db.int({ optional: true }) }).hooks({
      create: ({ input, invoker, now }) => {
        expectTypeOf(input).toEqualTypeOf<{
          readonly id?: string | null | undefined;
          readonly name: string;
          readonly age?: number | null | undefined;
        }>();
        expectTypeOf(invoker).toBeNullable();
        expectTypeOf(now).toEqualTypeOf<Date>();
        return {};
      },
    });
  });

  test("type create hook input: field with .default() is also non-nullable", () => {
    db.table("Test", {
      name: db.string(),
      status: db.string().default("active"),
    }).hooks({
      create: ({ input }) => {
        expectTypeOf(input.name).toEqualTypeOf<string>();
        expectTypeOf(input.status).toEqualTypeOf<string>();
        return {};
      },
    });
  });

  test("type create hook input: an optional field with a create hook is present, a serial field is absent", () => {
    db.table("Test", {
      tag: db.string({ optional: true }).hooks({ create: () => "tagged" }),
      seq: db.int().serial({ start: 1 }),
    }).hooks({
      create: ({ input }) => {
        expectTypeOf(input).toEqualTypeOf<{
          readonly id?: string | null | undefined;
          readonly tag: string | null;
        }>();
        return {};
      },
    });
  });

  test("type update hook: input is partial (nullable), oldRecord is full record", () => {
    db.table("Test", { name: db.string(), age: db.int({ optional: true }) }).hooks({
      update: ({ input, oldRecord, invoker, now }) => {
        expectTypeOf(input.name).toEqualTypeOf<string | null | undefined>();
        expectTypeOf(input.age).toEqualTypeOf<number | null | undefined>();
        expectTypeOf(oldRecord.name).toEqualTypeOf<string>();
        expectTypeOf(oldRecord.age).toEqualTypeOf<number | null>();
        expectTypeOf(invoker).toBeNullable();
        expectTypeOf(now).toEqualTypeOf<Date>();
        return {};
      },
    });
  });
});

describe("TailorDBType type-level validate (function form) tests", () => {
  test("newRecord has non-nullable required fields and nullable optional fields", () => {
    db.table("Test", {
      name: db.string(),
      email: db.string(),
      phone: db.string({ optional: true }),
    }).validate(({ newRecord, oldRecord }, issues) => {
      expectTypeOf(newRecord.name).toEqualTypeOf<string>();
      expectTypeOf(newRecord.email).toEqualTypeOf<string>();
      expectTypeOf(newRecord.phone).toEqualTypeOf<string | null>();
      expectTypeOf(oldRecord).toEqualTypeOf<Readonly<{
        id: string;
        name: string;
        email: string;
        phone: string | null;
      }> | null>();
      if (newRecord.name.length > 100) issues("name", "Name too long");
    });
  });

  test("issues function only accepts valid field paths", () => {
    assertType(
      db
        .table("Test", {
          name: db.string(),
          email: db.string(),
        })
        .validate(({ newRecord: _newRecord }, issues) => {
          issues("name", "ok");
          issues("email", "ok");
          // @ts-expect-error TS2345 — "nonexistent" is not a valid field path
          issues("nonexistent", "bad");
        }),
    );
  });

  test("issues function accepts dotted paths for nested fields", () => {
    assertType(
      db
        .table("Test", {
          profile: db.object({
            displayName: db.string(),
            email: db.string(),
          }),
        })
        .validate((_args, issues) => {
          issues("profile", "ok");
          issues("profile.displayName", "ok");
          issues("profile.email", "ok");
          // @ts-expect-error TS2345 — "profile.nonexistent" is not a valid nested path
          issues("profile.nonexistent", "bad");
        }),
    );
  });

  test("issues function accepts indexed paths for nested array fields", () => {
    assertType(
      db
        .table("Test", {
          items: db.object(
            {
              name: db.string(),
              qty: db.int(),
            },
            { array: true },
          ),
        })
        .validate(({ newRecord }, issues) => {
          issues("items", "ok");
          newRecord.items.forEach((item, i) => {
            if (!item.name) {
              issues(`items[${i}].name`, "required");
            }
            if (item.qty < 0) {
              issues(`items[${i}].qty`, "must be positive");
            }
          });
          // @ts-expect-error TS2345 — "items.name" (without index) is not valid for array fields
          issues("items.name", "bad");
          // @ts-expect-error TS2345 — "items.length" should not be a valid path
          issues("items.length", "bad");
        }),
    );
  });

  test("table type built inside a generic factory stays assignable when threaded through another generic factory's explicitly-parameterized signature", () => {
    interface DefineItemModuleParams<CustomFields extends Record<string, TailorAnyDBField>> {
      fields: CustomFields;
    }
    function defineItemModule<CustomFields extends Record<string, TailorAnyDBField>>(
      params: DefineItemModuleParams<CustomFields>,
    ) {
      return {
        item: db.table("Item", {
          unitId: db.string(),
          ...params.fields,
        }),
      };
    }

    const itemModule = defineItemModule({
      fields: { customField: db.string({ optional: true }).description("test") },
    });

    interface DefineProductModuleParams<CustomFields extends Record<string, TailorAnyDBField>> {
      item: ReturnType<typeof defineItemModule<CustomFields>>["item"];
    }
    function defineProductModule<CustomFields extends Record<string, TailorAnyDBField>>(
      params: DefineProductModuleParams<CustomFields>,
    ) {
      return params;
    }

    assertType(defineProductModule({ item: itemModule.item }));
  });

  test("table-level validate function stores in metadata", () => {
    const type = db
      .table("Test", {
        name: db.string(),
      })
      .validate((_args, _issues) => {});

    expect(type.metadata.typeValidate).toBeDefined();
  });

  test("table-level validate receives newRecord and oldRecord with correct types", () => {
    db.table("Test", {
      name: db.string(),
      age: db.int({ optional: true }),
    }).validate(({ newRecord, oldRecord }) => {
      expectTypeOf(newRecord.name).toEqualTypeOf<string>();
      expectTypeOf(newRecord.age).toEqualTypeOf<number | null>();
      if (oldRecord) {
        expectTypeOf(oldRecord.name).toEqualTypeOf<string>();
      }
    });
  });

  test("table-level validate types id and serial fields as nullable until oldRecord shows an update", () => {
    db.table("Test", {
      name: db.string(),
      seq: db.int().serial({ start: 1 }),
    }).validate(({ newRecord, oldRecord }) => {
      expectTypeOf(newRecord.name).toEqualTypeOf<string>();
      expectTypeOf(newRecord.id).toEqualTypeOf<string | null>();
      expectTypeOf(newRecord.seq).toEqualTypeOf<number | null>();
      if (oldRecord !== null) {
        expectTypeOf(newRecord.id).toEqualTypeOf<string>();
        expectTypeOf(newRecord.seq).toEqualTypeOf<number>();
        expectTypeOf(oldRecord.seq).toEqualTypeOf<number>();
      }
    });
  });
});

describe("db.object tests", () => {
  test("correctly infers basic object type", () => {
    const _objectType = db.table("Test", {
      user: db.object({
        name: db.string(),
        age: db.int(),
      }),
    });
    expectTypeOf<output<typeof _objectType>>().toEqualTypeOf<{
      id: string;
      user: {
        name: string;
        age: number;
      };
    }>();
  });

  test("nesting db.object causes type error", () => {
    assertType(
      db.object({
        name: db.string(),
        // @ts-expect-error Nested db.object() is not allowed
        profile: db.object({
          bio: db.string(),
        }),
      }),
    );
  });

  test("hooks on inner fields of db.object causes type error", () => {
    assertType(
      db.object({
        name: db.string(),
        // @ts-expect-error hooks on nested inner fields are not allowed
        stamped: db.string().hooks({
          create: ({ input }) => input ?? "default",
        }),
      }),
    );
  });

  test("default on inner fields of db.object causes type error", () => {
    assertType(
      db.object({
        // @ts-expect-error default on nested inner fields are not allowed
        name: db.string().default("unnamed"),
        status: db.string(),
      }),
    );
  });

  test("serial on inner fields of db.object causes type error", () => {
    assertType(
      db.object({
        name: db.string(),
        // @ts-expect-error serial on nested inner fields is not allowed
        number: db.int().serial({ start: 1 }),
      }),
    );
  });

  test("validate on inner fields of db.object is allowed", () => {
    assertType(
      db.object({
        status: db.string().validate(({ value }) => (value.length > 0 ? undefined : "required")),
      }),
    );
  });

  test("correctly infers object type with multiple modifiers", () => {
    const _objectType = db.table("Test", {
      optionalUsers: db.object(
        {
          name: db.string(),
          age: db.int({ optional: true }),
          tags: db.string({ array: true }),
        },
        { optional: true, array: true },
      ),
    });
    expectTypeOf<output<typeof _objectType>>().toEqualTypeOf<{
      id: string;
      optionalUsers?:
        | {
            name: string;
            age?: number | null;
            tags: string[];
          }[]
        | null;
    }>();
  });
});

describe("TailorField/TailorType compatibility tests", () => {
  test("can use TailorDBField inside t.type", () => {
    const _stringType = t.object({
      name: db.string(),
    });
    expectTypeOf<output<typeof _stringType>>().toEqualTypeOf<{
      name: string;
    }>();
  });

  test("t.object treats .default() fields as optional", () => {
    const obj = t.object({
      name: db.string(),
      score: db.int().default(0),
    });
    expectTypeOf<output<typeof obj>>().toEqualTypeOf<{
      name: string;
      score?: number;
    }>();
  });

  test("t.object with omitFields respects .default()", () => {
    const Order = db.table("Order", {
      totalPrice: db.int().default(0),
      quantity: db.int(),
    });
    const input = t.object(Order.omitFields(["id"]));
    expectTypeOf<output<typeof input>>().toEqualTypeOf<{
      quantity: number;
      totalPrice?: number;
    }>();
  });
});

describe("TailorDBType/TailorDBField description support", () => {
  test("TailorDBType description is set via second argument", () => {
    const userType = db.table("User", "User profile type", {
      name: db.string(),
    });

    expect(userType._description).toBe("User profile type");
    expect(userType.metadata.description).toBe("User profile type");
  });

  test("TailorDBField nested object supports description", () => {
    const profileType = db.table("Profile", {
      userInfo: db
        .object({
          name: db.string().description("Full name"),
          email: db.string().description("Email address"),
        })
        .description("User information object"),
    });

    expect(profileType.fields.userInfo.metadata.description).toBe("User information object");
    expect(profileType.fields.userInfo.fields.name.metadata.description).toBe("Full name");
    expect(profileType.fields.userInfo.fields.email.metadata.description).toBe("Email address");
  });

  test("TailorDBType can be used in resolver with description preserved", () => {
    const userType = db.table("User", "User type for resolver", {
      name: db.string().description("User name"),
      email: db.string().description("User email"),
    });

    // TailorDBType extends TailorType, so it should have _description
    // Type check removed - TailorType no longer exists
    expect(userType._description).toBe("User type for resolver");
    expect(userType.fields.name.metadata.description).toBe("User name");
    expect(userType.fields.email.metadata.description).toBe("User email");
  });
});

describe("TailorDBField fluent API type preservation", () => {
  test("description() preserves _output type", () => {
    const _field = db.string().description("A name field");
    expectTypeOf<output<typeof _field>>().toEqualTypeOf<string>();
  });

  test("description() on optional field preserves nullable type", () => {
    const _field = db.string({ optional: true }).description("Optional field");
    expectTypeOf<output<typeof _field>>().toEqualTypeOf<string | null>();
  });

  test("description() on array field preserves array type", () => {
    const _field = db.string({ array: true }).description("Array field");
    expectTypeOf<output<typeof _field>>().toEqualTypeOf<string[]>();
  });

  test("multiple method chain preserves type", () => {
    const _field = db
      .string()
      .description("Email address")
      .index()
      .validate(({ value }) => (!value.includes("@") ? "Invalid email" : undefined));
    expectTypeOf<output<typeof _field>>().toEqualTypeOf<string>();
  });

  test("chained methods on optional field preserve nullable type", () => {
    const _field = db.int({ optional: true }).description("Optional count").index();
    expectTypeOf<output<typeof _field>>().toEqualTypeOf<number | null>();
  });

  test("relation() preserves uuid type", () => {
    const User = db.table("User", { name: db.string() });
    const _field = db
      .uuid()
      .description("User reference")
      .relation({ type: "n-1", toward: { table: User } });
    expectTypeOf<output<typeof _field>>().toEqualTypeOf<string>();
  });
});

describe("TailorDBType files method tests", () => {
  test("files method adds file fields to metadata", () => {
    const userType = db
      .table("User", {
        name: db.string(),
      })
      .files({
        avatar: "profile image",
        document: "user document",
      });

    expect(userType.metadata.files).toEqual({
      avatar: "profile image",
      document: "user document",
    });
  });

  test("files field names cannot conflict with existing field names (type error)", () => {
    const _userType = db.table("User", {
      name: db.string(),
      avatar: db.string(), // existing field
    });

    type FilesParam = Parameters<typeof _userType.files>[0];
    expectTypeOf<FilesParam>().toExtend<{
      avatar?: TypeLevelError<"file keys cannot use existing field names">;
    }>();
    expectTypeOf<FilesParam>().not.toExtend<{
      nonExists?: TypeLevelError<"file keys cannot use existing field names">;
    }>();

    // @ts-expect-error file keys cannot use existing field names
    _userType.files({ avatar: "profile image" });
  });

  test("files field names that do not conflict are allowed", () => {
    const _userType = db.table("User", {
      name: db.string(),
    });

    type FilesParam = Parameters<typeof _userType.files>[0];
    // "avatar" is not an existing field, so it should be allowed
    expectTypeOf<{ avatar: string }>().toExtend<FilesParam>();
    expectTypeOf<{ avatar?: never }>().not.toExtend<FilesParam>();
  });
});

describe("TailorDBField runtime validation tests", () => {
  const invoker: TailorPrincipal = {
    id: "test",
    type: "user",
    workspaceId: "workspace-test",
    attributes: {},
    attributeList: [],
  };
  const data = {};

  test.each([
    ["uuid", db.uuid()],
    ["string", db.string()],
    ["boolean", db.bool()],
    ["integer", db.int()],
    ["float", db.float()],
    ["date", db.date()],
    ["datetime", db.datetime()],
    ["time", db.time()],
    ["enum", db.enum(["a"])],
    ["nested", db.object({ name: db.string() })],
  ])("sets field.type to %s", (type, field) => {
    expect(field.type).toBe(type);
  });

  test("validates nested object values", () => {
    const field = db.object({
      name: db.string(),
      age: db.int({ optional: true }),
    });
    expect(field.parse({ value: { name: "test", age: 30 }, data, invoker })).toEqual({
      value: { name: "test", age: 30 },
    });

    const bad = field.parse({ value: { name: 123 }, data, invoker });
    expect(bad.issues?.[0]?.path).toEqual(["name"]);
    expect(bad.issues?.[0]?.message).toBe("Expected a string: received 123");
  });
});

describe("TailorDBType features tests", () => {
  test("features() stores settings without normalization", () => {
    const logType = db.table("Log", { message: db.string() }).features({
      aggregation: true,
      bulkUpsert: true,
      gqlOperations: { create: false, read: false, delete: false },
    });
    expect(logType.metadata.settings).toEqual({
      aggregation: true,
      bulkUpsert: true,
      gqlOperations: { create: false, read: false, delete: false },
    });

    const auditType = db.table("Audit", { action: db.string() }).features({
      aggregation: true,
      gqlOperations: "query",
    });
    expect(auditType.metadata.settings).toEqual({ aggregation: true, gqlOperations: "query" });
  });
});

describe("TailorDBType indexes tests", () => {
  const orderFields = () => ({
    a: db.string(),
    b: db.string(),
    c: db.string(),
    a_b: db.string(),
    b_c: db.string(),
  });

  test("indexes() stores each index under its name, derived from the fields when omitted", () => {
    const order = db
      .table("Order", orderFields())
      .indexes(
        { fields: ["a_b", "c"], unique: true },
        { fields: ["a", "b"], name: "order_lookup" },
      );

    expect(order.metadata.indexes).toEqual({
      idx_a_b_c: { fields: ["a_b", "c"], unique: true },
      order_lookup: { fields: ["a", "b"], unique: undefined },
    });
  });

  test("error when two field lists derive the same index name", () => {
    expect(() =>
      db
        .table("Order", orderFields())
        .indexes({ fields: ["a_b", "c"], unique: true }, { fields: ["a", "b_c"] }),
    ).toThrow(
      'Index name "idx_a_b_c" on table "Order" is duplicated between the indexes on fields ["a_b", "c"] (unique) and ["a", "b_c"]. ' +
        'Use the "name" option in .indexes() to specify a unique name.',
    );
  });

  test("error when an index name is written twice", () => {
    expect(() =>
      db
        .table("Order", orderFields())
        .indexes(
          { name: "order_lookup", fields: ["a", "b"], unique: true },
          { name: "order_lookup", fields: ["b", "c"] },
        ),
    ).toThrow(
      'Index name "order_lookup" on table "Order" is duplicated between the indexes on fields ["a", "b"] (unique) and ["b", "c"].',
    );
  });

  test("error when a written index name equals the name derived for another index", () => {
    expect(() =>
      db
        .table("Order", orderFields())
        .indexes({ fields: ["a", "b"], unique: true }, { name: "idx_a_b", fields: ["b", "c"] }),
    ).toThrow(
      'Index name "idx_a_b" on table "Order" is duplicated between the indexes on fields ["a", "b"] (unique) and ["b", "c"].',
    );
  });

  test("error when one field list is declared both unique and not unique", () => {
    expect(() =>
      db
        .table("Order", orderFields())
        .indexes({ fields: ["a", "b"], unique: true }, { fields: ["a", "b"] }),
    ).toThrow(
      'Index name "idx_a_b" on table "Order" is duplicated between the indexes on fields ["a", "b"] (unique) and ["a", "b"].',
    );
  });

  test("error when one index name is declared with the fields in another order", () => {
    expect(() =>
      db
        .table("Order", orderFields())
        .indexes({ fields: ["a", "b"], name: "idx_b_a" }, { fields: ["b", "a"] }),
    ).toThrow(
      'Index name "idx_b_a" on table "Order" is duplicated between the indexes on fields ["a", "b"] and ["b", "a"].',
    );
  });

  test("an index repeated with the same fields and uniqueness is stored once", () => {
    const order = db
      .table("Order", orderFields())
      .indexes({ fields: ["a", "b"] }, { fields: ["a", "b"], unique: false });

    expect(order.metadata.indexes).toEqual({ idx_a_b: { fields: ["a", "b"], unique: false } });
  });

  test("error when an index is named __proto__", () => {
    expect(() =>
      db
        .table("Order", orderFields())
        .indexes({ name: "__proto__", fields: ["a", "b"], unique: true }),
    ).toThrow('Index name "__proto__" on table "Order" is not supported.');
  });

  test("indexes() can be called again after a rejected call", () => {
    const order = db.table("Order", orderFields());

    expect(() =>
      order.indexes({ fields: ["a_b", "c"], unique: true }, { fields: ["a", "b_c"] }),
    ).toThrow('Index name "idx_a_b_c"');
    expect(
      order.indexes({ fields: ["a_b", "c"], unique: true }, { fields: ["a", "b_c"], name: "a_bc" })
        .metadata.indexes,
    ).toEqual({
      idx_a_b_c: { fields: ["a_b", "c"], unique: true },
      a_bc: { fields: ["a", "b_c"], unique: undefined },
    });
  });
});

describe("TailorDBField immutability", () => {
  test("field.hooks() returns a new field without mutating the original", () => {
    const original = db.string();
    const withHooks = original.hooks({ create: () => "created" });

    // hooks() should return a NEW field
    expect(withHooks).not.toBe(original);
    // Original should NOT have hooks
    expect(original.metadata.hooks).toBeUndefined();
    // New field should have hooks
    expect(withHooks.metadata.hooks?.create).toBeDefined();
  });

  test("field.validate() returns a new field without mutating the original", () => {
    const original = db.string();
    const withValidate = original.validate(({ value }) =>
      value.length <= 0 ? "Must not be empty" : undefined,
    );

    expect(withValidate).not.toBe(original);
    expect(original.metadata.validate).toBeUndefined();
    expect(withValidate.metadata.validate).toHaveLength(1);
  });

  test("field.description() returns a new field without mutating the original", () => {
    const original = db.string();
    const withDesc = original.description("desc");

    expect(withDesc).not.toBe(original);
    expect(original.metadata.description).toBeUndefined();
    expect(withDesc.metadata.description).toBe("desc");
  });

  test("field.index() returns a new field without mutating the original", () => {
    const original = db.string();
    const withIndex = original.index();

    expect(withIndex).not.toBe(original);
    expect(original.metadata.index).toBeUndefined();
    expect(withIndex.metadata.index).toBe(true);
  });

  test("field.unique() returns a new field without mutating the original", () => {
    const original = db.string();
    const withUnique = original.unique();

    expect(withUnique).not.toBe(original);
    expect(original.metadata.unique).toBeUndefined();
    expect(withUnique.metadata.unique).toBe(true);
  });

  test("field.serial() returns a new field without mutating the original", () => {
    const original = db.int();
    const withSerial = original.serial({ start: 1 });

    expect(withSerial).not.toBe(original);
    expect(original.metadata.serial).toBeUndefined();
    expect(withSerial.metadata.serial).toEqual({ start: 1 });
  });

  test("field.vector() returns a new field without mutating the original", () => {
    const original = db.string();
    const withVector = original.vector();

    expect(withVector).not.toBe(original);
    expect(original.metadata.vector).toBeUndefined();
    expect(withVector.metadata.vector).toBe(true);
  });

  test("field.relation() returns a new field without mutating the original", () => {
    const User = db.table("User", { name: db.string() });
    const original = db.uuid();
    const withRelation = original.relation({ type: "n-1", toward: { table: User } });

    expect(withRelation).not.toBe(original);
    expect(original.rawRelation).toBeUndefined();
    expect(withRelation.rawRelation).toBeDefined();
  });

  test("chained fluent calls produce correct result", () => {
    const field = db
      .string()
      .description("name")
      .index()
      .hooks({ create: () => "x" });

    expect(field.metadata.description).toBe("name");
    expect(field.metadata.index).toBe(true);
    expect(field.metadata.hooks?.create).toBeDefined();
  });
});

describe("TailorDBType does not mutate shared fields", () => {
  test("type.hooks() does not affect other types sharing the same field", () => {
    const sharedField = db.string();

    const typeA = db.table("TypeA", { name: sharedField }).hooks({ create: () => ({ name: "A" }) });
    const typeB = db.table("TypeB", { name: sharedField });

    expect(typeA.metadata.typeHook?.create).toBeDefined();
    expect(typeB.metadata.typeHook).toBeUndefined();
    expect(sharedField.metadata.hooks).toBeUndefined();
  });

  test("type.validate() does not mutate the shared field", () => {
    const sharedField = db.string();

    const typeA = db.table("TypeA", { email: sharedField }).validate(({ newRecord }, issues) => {
      if (!newRecord.email.includes("@")) {
        issues("email", "Invalid email");
      }
    });
    const typeB = db.table("TypeB", { email: sharedField });

    expect(typeA.metadata.typeValidate).toBeDefined();
    expect(typeB.metadata.typeValidate).toBeUndefined();
    expect(sharedField.metadata.validate).toBeUndefined();
  });

  test("hooks() does not replace entries in the original fields record", () => {
    const nameField = db.string();
    const fields = { name: nameField };

    db.table("TypeA", fields).hooks({ create: () => ({ name: "hooked" }) });

    expect(fields.name).toBe(nameField);
  });
});

describe("TailorDBField clone tests", () => {
  test("keeps a class-based hook defined on the prototype when a modifier is chained", () => {
    class Hooks {
      get create() {
        return () => "from-prototype";
      }
    }
    const field = db
      .string()
      .hooks(new Hooks() as never)
      .description("label");
    expect((field.metadata.hooks as { create?: () => string }).create?.()).toBe("from-prototype");
  });

  test("clones field with same metadata", () => {
    const original = db.string().description("test description").index();
    const cloned = original.clone();

    expect(cloned.metadata.description).toBe("test description");
    expect(cloned.metadata.index).toBe(true);
    expect(cloned.metadata.required).toBe(true);
  });

  test("cloned field is independent from original", () => {
    const original = db.string().description("original");
    const cloned = original.clone();
    const indexed = cloned.index();

    expect(indexed.metadata.index).toBe(true);
    expect(cloned.metadata.index).toBeUndefined();
    expect(original.metadata.index).toBeUndefined();
    expect(cloned.metadata.description).toBe("original");
    expect(original.metadata.description).toBe("original");
  });

  test("clone with optional override sets required and keeps array", () => {
    const required = db.string();
    expect(required.metadata.required).toBe(true);

    const optional = required.clone({ optional: true });
    expect(optional.metadata.required).toBe(false);
    expect(optional.clone({ optional: false }).metadata.required).toBe(true);

    const optionalArray = db.string({ array: true }).clone({ optional: true });
    expect(optionalArray.metadata.required).toBe(false);
    expect(optionalArray.metadata.array).toBe(true);

    // Original remains unchanged
    expect(required.metadata.required).toBe(true);
  });

  test("clone with array override", () => {
    const single = db.int();
    const array = single.clone({ array: true });

    expect(array.metadata.array).toBe(true);
    expectTypeOf<output<typeof array>>().toEqualTypeOf<number[]>();
  });

  test("clone preserves enum value output type", () => {
    const original = db.enum(["active", "inactive"], { array: true });
    const cloned = original.clone();

    expect(cloned.metadata.array).toBe(true);
    expectTypeOf<output<typeof cloned>>().toEqualTypeOf<("active" | "inactive")[]>();
  });

  test("clone preserves existing optional output when overriding array", () => {
    const original = db.object({ name: db.string() }, { optional: true });
    const cloned = original.clone({ array: true });

    expect(cloned.metadata.required).toBe(false);
    expect(cloned.metadata.array).toBe(true);
    expectTypeOf<output<typeof cloned>>().toEqualTypeOf<{ name: string }[] | null>();
  });

  test("clone with both optional and array overrides", () => {
    const original = db.string();
    const cloned = original.clone({ optional: true, array: true });

    expect(cloned.metadata.required).toBe(false);
    expect(cloned.metadata.array).toBe(true);
    expectTypeOf<output<typeof cloned>>().toEqualTypeOf<string[] | null>();
  });

  test("pickFields with options preserves field output base type", () => {
    const User = db.table("User", {
      role: db.enum(["admin", "member"]),
      profile: db.object({ name: db.string() }, { optional: true }),
    });

    const picked = User.pickFields(["role", "profile"], { array: true });

    expectTypeOf<output<(typeof picked)["role"]>>().toEqualTypeOf<("admin" | "member")[]>();
    expectTypeOf<output<(typeof picked)["profile"]>>().toEqualTypeOf<{ name: string }[] | null>();
  });

  test("pickFields with options keeps the declared fields of an object field", () => {
    const Shop = db.table("Shop", {
      address: db.object({ city: db.string(), zip: db.string() }),
    });

    const picked = Shop.pickFields(["address"], { optional: true });

    expectTypeOf(picked.address.fields).toEqualTypeOf(
      Shop.fields.address.clone({ optional: true }).fields,
    );
    expectTypeOf<keyof typeof picked.address.fields>().toEqualTypeOf<"city" | "zip">();
    expect(Object.keys(picked.address.fields)).toEqual(["city", "zip"]);
  });

  test("pickFields throws a clear error for a field that doesn't exist on the table yet", () => {
    const table = db.table("Order", { name: db.string() });

    expect(() =>
      table.pickFields([
        // Simulates a field a plugin injects into the table's static type via
        // PluginFieldExtensions — it isn't in `fields` until `tailor generate` runs.
        // @ts-expect-error "status" is not a real field on this table
        "status",
      ]),
    ).toThrow('pickFields(): field "status" does not exist on this table yet.');
  });

  test("clones unique modifier correctly", () => {
    const original = db.string().unique();
    const cloned = original.clone();

    expect(cloned.metadata.unique).toBe(true);
    expect(cloned.metadata.index).toBe(true);
  });

  test("clones relation config correctly", () => {
    const User = db.table("User", { name: db.string() });
    const original = db.uuid().relation({
      type: "n-1",
      toward: { table: User, as: "author" },
      backward: "posts",
    });
    const cloned = original.clone();

    expect(cloned.rawRelation).toBeDefined();
    expect(cloned.rawRelation?.type).toBe("n-1");
    expect(cloned.rawRelation?.toward.table).toBe("User");
    expect(cloned.rawRelation?.toward.as).toBe("author");
    expect(cloned.rawRelation?.backward).toBe("posts");

    // Verify deep copy (different reference)
    expect(cloned.rawRelation).not.toBe(original.rawRelation);
    expect(cloned.rawRelation?.toward).not.toBe(original.rawRelation?.toward);
  });

  test("clones hooks correctly", () => {
    const createHook = () => "created";
    const original = db.string().hooks({ create: createHook });
    const cloned = original.clone();

    expect(cloned.metadata.hooks).toBeDefined();
    expect(cloned.metadata.hooks?.create).toBe(createHook);

    // Verify deep copy (different reference)
    expect(cloned.metadata.hooks).not.toBe(original.metadata.hooks);
  });

  test("clones validate correctly", () => {
    const validator: FieldValidateInput<string> = ({ value }) =>
      value.length <= 0 ? "Must not be empty" : undefined;
    const original = db.string().validate(validator);
    const cloned = original.clone();

    expect(cloned.metadata.validate).toBeDefined();
    expect(cloned.metadata.validate).toHaveLength(1);

    // Verify deep copy (different reference)
    expect(cloned.metadata.validate).not.toBe(original.metadata.validate);
  });

  test("rejects changing the array shape of a validated field but allows keeping it", () => {
    const scalar = db
      .string()
      .validate(({ value }) => (value.length > 0 ? undefined : "must not be empty"));
    const array = db
      .string({ array: true })
      .validate(({ value }) => (value.length > 0 ? undefined : "must not be empty"));
    const type = db.table("ValidatedClone", { value: scalar });
    const mixedType = db.table("MixedValidatedClone", {
      validated: scalar,
      plain: db.string(),
    });
    const arrayType = db.table("ValidatedArrayClone", { value: array });

    type ScalarCloneOptions = Parameters<typeof scalar.clone>[0];
    type ArrayCloneOptions = Parameters<typeof array.clone>[0];
    type InvalidPickOptions = Parameters<typeof type.pickFields<"value", { array: true }>>[1];
    type InvalidMixedPickOptions = Parameters<
      typeof mixedType.pickFields<"validated" | "plain", { array: true }>
    >[1];
    type AllowedArrayPickOptions = Parameters<
      typeof arrayType.pickFields<"value", { array: true }>
    >[1];
    type ArrayShapeError =
      TypeLevelError<"array cannot be changed on fields with custom validation">;
    type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
    type Expect<T extends true> = T;
    type _ScalarCloneOptions = Expect<
      Equal<ScalarCloneOptions, { optional?: boolean; array?: false } | undefined>
    >;
    type _ArrayCloneOptions = Expect<
      Equal<ArrayCloneOptions, { optional?: boolean; array?: true } | undefined>
    >;
    type _InvalidPickOptions = Expect<Equal<InvalidPickOptions, { array: true } & ArrayShapeError>>;
    type _InvalidMixedPickOptions = Expect<
      Equal<InvalidMixedPickOptions, { array: true } & ArrayShapeError>
    >;
    type _AllowedArrayPickOptions = Expect<Equal<AllowedArrayPickOptions, { array: true }>>;
    const scalarClone = scalar.clone.bind(scalar) as (options?: FieldOptions) => unknown;
    const arrayClone = array.clone.bind(array) as (options?: FieldOptions) => unknown;
    const expectedError = "Cannot change the array option on a field with custom validation";

    expect(() => scalarClone({ array: true })).toThrow(expectedError);
    expect(() => arrayClone({ array: false })).toThrow(expectedError);
    expect(() => scalar.clone({ array: false })).not.toThrow();
    expect(() => arrayType.pickFields(["value"], { array: true })).not.toThrow();
  });

  test("clones serial config correctly", () => {
    const original = db.int().serial({ start: 100 });
    const cloned = original.clone();

    expect(cloned.metadata.serial).toEqual({ start: 100 });

    // Verify deep copy (different reference)
    expect(cloned.metadata.serial).not.toBe(original.metadata.serial);
  });

  test("clones vector config correctly", () => {
    const original = db.string().vector();
    const cloned = original.clone();

    expect(cloned.metadata.vector).toBe(true);
  });

  test("clones enum field correctly", () => {
    const original = db.enum(["active", "inactive", "pending"]);
    const cloned = original.clone();

    expect(cloned.metadata.allowedValues).toEqual([
      { value: "active", description: "" },
      { value: "inactive", description: "" },
      { value: "pending", description: "" },
    ]);

    // Verify deep copy (different reference)
    expect(cloned.metadata.allowedValues).not.toBe(original.metadata.allowedValues);
    expect(cloned.metadata.allowedValues?.[0]).not.toBe(original.metadata.allowedValues?.[0]);
  });

  test("clones nested object field correctly", () => {
    const original = db.object({
      name: db.string(),
      age: db.int({ optional: true }),
    });
    const cloned = original.clone();

    expect(cloned.fields.name).toBeDefined();
    expect(cloned.fields.age).toBeDefined();

    // Verify deep copy (different reference)
    expect(cloned.fields).not.toBe(original.fields);
    expect(cloned.fields.name).not.toBe(original.fields.name);
    expect(cloned.fields.age).not.toBe(original.fields.age);
  });
});

describe("TailorDBField decimal type tests", () => {
  test("decimal field outputs string type correctly", () => {
    const _decimalType = db.table("Test", {
      price: db.decimal(),
    });
    expectTypeOf<output<typeof _decimalType>>().toEqualTypeOf<{
      id: string;
      price: string;
    }>();
  });

  test("optional decimal field outputs string | null type correctly", () => {
    const _decimalType = db.table("Test", {
      discount: db.decimal({ optional: true }),
    });
    expectTypeOf<output<typeof _decimalType>>().toEqualTypeOf<{
      id: string;
      discount?: string | null;
    }>();
  });

  test("decimal with scale stores scale in metadata", () => {
    const field = db.decimal({ scale: 2 });
    expect(field.type).toBe("decimal");
    expect(field._metadata.scale).toBe(2);
  });

  test("decimal without scale has no scale in metadata", () => {
    const field = db.decimal();
    expect(field.type).toBe("decimal");
    expect(field._metadata.scale).toBeUndefined();
  });

  test("decimal scale validation accepts 0 and 12 and rejects values outside them", () => {
    expect(() => db.decimal({ scale: 0 })).not.toThrow();
    expect(() => db.decimal({ scale: 12 })).not.toThrow();
    expect(() => db.decimal({ scale: -1 })).toThrow("scale must be an integer between 0 and 12");
    expect(() => db.decimal({ scale: 13 })).toThrow("scale must be an integer between 0 and 12");
  });

  test("decimal scale validation rejects non-integer values", () => {
    expect(() => db.decimal({ scale: 1.5 })).toThrow("scale must be an integer between 0 and 12");
  });
});

describe("TailorDBField date representation", () => {
  test("db date fields never follow the resolver date default", () => {
    expect(db.date().metadata).not.toHaveProperty("as");
    expect(db.datetime().metadata).not.toHaveProperty("as");
    expect(db.time().metadata).not.toHaveProperty("as");
  });
});
