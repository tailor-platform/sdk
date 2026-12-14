import { assertType, describe, test, expectTypeOf } from "vitest";
import { t } from "./type";
import type { TypeLevelError } from "#/types/helpers";

describe("typeName method type safety", () => {
  test("invalid field modifiers expose type-level error messages", () => {
    const described = t.string().description("Name");
    expectTypeOf(described.description).toEqualTypeOf<
      TypeLevelError<".description() has already been set">
    >();

    const scalar = t.string();
    expectTypeOf(scalar.typeName).toEqualTypeOf<
      TypeLevelError<"typeName can only be set on enum or object fields">
    >();

    const named = t.enum(["active", "inactive"]).typeName("Status");
    expectTypeOf(named.typeName).toEqualTypeOf<
      TypeLevelError<".typeName() has already been set">
    >();

    const validated = t.string().validate(() => undefined);
    expectTypeOf(validated.validate).toEqualTypeOf<
      TypeLevelError<".validate() has already been set">
    >();
  });

  test("should allow typeName on enum types", () => {
    const enumField = t.enum(["active", "inactive"]);
    const withTypeName = enumField.typeName("CustomEnum");

    expectTypeOf(withTypeName).not.toBeNever();
  });

  test("should allow typeName on nested object types", () => {
    const objectField = t.object({
      count: t.int(),
    });
    const withTypeName = objectField.typeName("CustomObject");

    expectTypeOf(withTypeName).not.toBeNever();
  });

  test("should NOT allow typeName on string type", () => {
    const stringField = t.string();
    // @ts-expect-error - typeName should not be callable on scalar types
    assertType(stringField.typeName("InvalidTypeName"));
  });

  test("should NOT allow typeName on int type", () => {
    const intField = t.int();
    // @ts-expect-error - typeName should not be callable on scalar types
    assertType(intField.typeName("InvalidTypeName"));
  });

  test("should NOT allow typeName on uuid type", () => {
    const uuidField = t.uuid();
    // @ts-expect-error - typeName should not be callable on scalar types
    assertType(uuidField.typeName("InvalidTypeName"));
  });

  test("should NOT allow typeName on boolean type", () => {
    const boolField = t.bool();
    // @ts-expect-error - typeName should not be callable on scalar types
    assertType(boolField.typeName("InvalidTypeName"));
  });

  test("should NOT allow typeName on float type", () => {
    const floatField = t.float();
    // @ts-expect-error - typeName should not be callable on scalar types
    assertType(floatField.typeName("InvalidTypeName"));
  });

  test("should NOT allow typeName on date type", () => {
    const dateField = t.date();
    // @ts-expect-error - typeName should not be callable on scalar types
    assertType(dateField.typeName("InvalidTypeName"));
  });

  test("should NOT allow typeName on datetime type", () => {
    const datetimeField = t.datetime();
    // @ts-expect-error - typeName should not be callable on scalar types
    assertType(datetimeField.typeName("InvalidTypeName"));
  });

  test("should NOT allow typeName on time type", () => {
    const timeField = t.time();
    // @ts-expect-error - typeName should not be callable on scalar types
    assertType(timeField.typeName("InvalidTypeName"));
  });

  test("should allow chaining description and typeName on enum", () => {
    const enumField = t
      .enum(["active", "inactive"])
      .description("Status enum")
      .typeName("StatusEnum");

    expectTypeOf(enumField).not.toBeNever();
  });

  test("should allow chaining description and typeName on object", () => {
    const objectField = t
      .object({
        count: t.int(),
      })
      .description("Metadata object")
      .typeName("MetadataObject");

    expectTypeOf(objectField).not.toBeNever();
  });

  test("should NOT allow calling typeName twice", () => {
    const enumField = t.enum(["active", "inactive"]).typeName("FirstName");
    // @ts-expect-error - typeName should not be callable twice
    assertType(enumField.typeName("SecondName"));
  });
});
